import { createStore } from "solid-js/store";
import { batch, createMemo, createRoot } from "solid-js";
import { authClient } from "@shared/lib/auth-client";
import { profileApi } from "@modules/profile/data/profile.api";
import type { ProfileType } from '@app/schema/dto';
import { type RbacModule, type PermissionSlug, type AnyPermissionSlug, type ActionsForModule, SYSTEM_ROLES } from '@app/schema/enums';
import { resolveAllowedModulesFromFeatures, isUsableSubscriptionStatus } from '@app/schema/backend';
import { connect, disconnect, enableReconnect } from "@shared/store/sse.store";
import { broadcast, BroadcastEvents } from "@shared/store/broadcast.store";
import { brandingActions, applyBranding, getSubdomain } from "./branding.store";
import { ApiError, parseApiError } from "@shared/utils/api-errors";
import { invalidateOrgCache, primeOrgCache, buildHandoffTargetUrl, getSafeRedirectPath, resolvePostAuthRouting, type BetterAuthOrg } from "../utils/resolve-routing";
import { authApi } from '../api/auth.api';

// Prevent multiple initStore() calls
let storeInitialized = false;

// In-flight dedup for initSession — prevents duplicate /me calls
// when auth.routes.tsx and router.tsx both call initSession() in sequence
let initSessionPromise: Promise<boolean> | null = null;

// Single-flight guard for global 401 handling
let unauthorizedDropPromise: Promise<void> | null = null;

const PUBLIC_AUTH_PATHS = [
    '/login',
    '/register',
    '/verify-email',
    '/accept-invitation',
    '/forgot-password',
    '/reset-password',
];

export function isPublicAuthPath(pathname: string): boolean {
    return PUBLIC_AUTH_PATHS.some(prefix => pathname.startsWith(prefix));
}

// --- CONFIGURACIÓN ---
const SESSION_FLAG_KEY = 'hasSession';
const SESSION_HINT_COOKIE = 'zelys_session_hint';

// Current session ID & active organization ID
let currentSessionId: string | null = null;
let currentActiveOrgId: string | null = null;

// Helper to strip non-serializable fields from ProfileType before sending via BroadcastChannel
const sanitizeUser = ({
    id,
    username,
    name,
    email,
    emailVerified,
    mustChangePassword,
    twoFactorEnabled,
    roles,
    permissions,
    entity,
    image,
    companyId,
    companySlug,
    organizationId,
    membershipStatus,
    plan,
    planName,
    planStatus,
    planPeriodEnd,
    gracePeriodEndsAt,
    features,
}: ProfileType): Partial<ProfileType> => ({
    id,
    username,
    name,
    email,
    emailVerified,
    mustChangePassword,
    twoFactorEnabled,
    roles,
    permissions,
    entity,
    image,
    companyId,
    companySlug,
    organizationId,
    membershipStatus,
    plan,
    planName,
    planStatus,
    planPeriodEnd,
    gracePeriodEndsAt,
    features,
});

// --- ESTADO REACTIVO ---
interface AuthState {
    user: ProfileType | null;
    status: 'idle' | 'loading' | 'authenticated' | 'unauthenticated';
}

const [state, setState] = createStore<AuthState>({
    user: null,
    status: 'idle',
});

// --- HELPERS ---

const getParentCookieDomain = (): string | null => {
    if (typeof window === 'undefined') return null;
    const host = window.location.hostname.toLowerCase();
    if (host === 'zelys.app' || host.endsWith('.zelys.app')) {
        return '.zelys.app';
    }
    return null;
};

const hasSessionHint = (): boolean => {
    if (typeof window === 'undefined') return false;
    if (localStorage.getItem(SESSION_FLAG_KEY) === 'true') return true;
    return typeof document !== 'undefined' && document.cookie.split('; ').some((c) => c === `${SESSION_HINT_COOKIE}=1`);
};

const setSessionFlag = (active: boolean) => {
    if (typeof window === 'undefined') return;
    if (active) localStorage.setItem(SESSION_FLAG_KEY, 'true');
    else localStorage.removeItem(SESSION_FLAG_KEY);

    if (typeof document !== 'undefined') {
        const domain = getParentCookieDomain();
        const domainAttr = domain ? `; Domain=${domain}` : '';
        const secureAttr = window.location.protocol === 'https:' ? '; Secure' : '';
        if (active) {
            // Non-sensitive boolean UX hint shared across *.zelys.app subdomains (30 days)
            document.cookie = `${SESSION_HINT_COOKIE}=1; Path=/; Max-Age=2592000; SameSite=Lax${domainAttr}${secureAttr}`;
        } else {
            document.cookie = `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${domainAttr}${secureAttr}`;
            if (domain) {
                // Also clear host-only cookie if any existed
                document.cookie = `${SESSION_HINT_COOKIE}=; Path=/; Max-Age=0; SameSite=Lax${secureAttr}`;
            }
        }
    }
};

export const markSessionHintActive = () => {
    setSessionFlag(true);
};

const hydrateAuthenticatedSession = async () => {
    // Parallel: fetch user's organizations and full ERP profile simultaneously
    const [orgListRes, profile] = await Promise.all([
        authClient.organization.list(),
        profileApi.getMe(),
    ]);
    const organizations = (orgListRes?.data || []) as BetterAuthOrg[];
    primeOrgCache(organizations);
    currentSessionId = profile.sessionId ?? null;
    const user = profile as ProfileType;

    batch(() => {
        setState('user', user);
        setState('status', 'authenticated');
    });
    setSessionFlag(true);

    // WebSocket / SSE connection
    enableReconnect();
    connect(currentSessionId);

    // Notify other tabs via centralized broadcast (remote only, leaving active tab navigation to Login.tsx)
    broadcast.emit(BroadcastEvents.AUTH_LOGIN, { user: sanitizeUser(user), sessionId: currentSessionId }, { remoteOnly: true });

    // Sync branding if user has a companySlug
    if (user.companySlug) {
        brandingActions.loadBrandingForSlug(user.companySlug);
    }

    // Atomic in-memory hydration of modules (0ms navigation)
    if (Array.isArray(profile.modules)) {
        const { actions: moduleActions } = await import('@shared/store/modules.store');
        moduleActions.setModules(profile.modules, user);
    }

    return { requiresTwoFactor: false as const, user, sessionId: currentSessionId, organizations };
};

// --- ACTIONS ---

export const actions = {
    login: async (credentials: { email: string; password: string; turnstileToken?: string | null }) => {
        setState('status', 'loading');
        try {
            invalidateOrgCache();
            const emailOrUsername = credentials.email.trim();
            const isEmail = emailOrUsername.includes('@');
            const turnstileHeaders = credentials.turnstileToken
                ? { 'x-turnstile-token': credentials.turnstileToken }
                : {};
            let authRes;
            if (isEmail) {
                authRes = await authClient.signIn.email({
                    email: emailOrUsername,
                    password: credentials.password,
                    fetchOptions: { headers: turnstileHeaders },
                });
            } else {
                authRes = await authClient.signIn.username({
                    username: emailOrUsername,
                    password: credentials.password,
                    fetchOptions: { headers: turnstileHeaders },
                });
            }

            if (authRes.error) {
                throw new ApiError(parseApiError(authRes.error));
            }

            // Better Auth twoFactor plugin returns { twoFactorRedirect: true } before creating a session
            const responseData = authRes.data as { twoFactorRedirect?: boolean } | null | undefined;
            if (responseData?.twoFactorRedirect) {
                setState('status', 'unauthenticated');
                return { requiresTwoFactor: true as const };
            }

            return await hydrateAuthenticatedSession();
        } catch (error) {
            setState('status', 'unauthenticated');
            throw error;
        }
    },

    /**
     * Completes a pending Better Auth two-factor login challenge (TOTP or backup code)
     * and hydrates the full ERP profile/session context.
     */
    completeTwoFactorLogin: async (payload: { code: string; mode: 'totp' | 'backup'; trustDevice?: boolean }) => {
        setState('status', 'loading');
        try {
            invalidateOrgCache();
            const cleanCode = payload.code.trim();
            const res = payload.mode === 'backup'
                ? await authClient.twoFactor.verifyBackupCode({
                    code: cleanCode,
                    trustDevice: Boolean(payload.trustDevice),
                })
                : await authClient.twoFactor.verifyTotp({
                    code: cleanCode,
                    trustDevice: Boolean(payload.trustDevice),
                });

            if (res.error) {
                throw new ApiError(parseApiError(res.error));
            }

            return await hydrateAuthenticatedSession();
        } catch (error) {
            setState('status', 'unauthenticated');
            throw error;
        }
    },

    /**
     * Single-flight 401 handler: cleanly awaits local logout/cache cleanup
     * and redirects to /login preserving the intended ?redirect= destination.
     */
    handleUnauthorizedDrop: async () => {
        if (typeof window === 'undefined') return;
        if (isPublicAuthPath(window.location.pathname)) return;
        if (unauthorizedDropPromise) return unauthorizedDropPromise;

        unauthorizedDropPromise = (async () => {
            try {
                const currentHref = `${window.location.pathname}${window.location.search}${window.location.hash}`;
                const safeRedirect = getSafeRedirectPath(currentHref);
                await actions.logout(false);
                const loginTarget = safeRedirect !== '/dashboard'
                    ? `/login?redirect=${encodeURIComponent(safeRedirect)}`
                    : '/login';
                window.location.href = loginTarget;
            } finally {
                unauthorizedDropPromise = null;
            }
        })();

        return unauthorizedDropPromise;
    },

    /**
     * Switch active organization (Company) in Better-Auth session & reload ERP context
     */
    switchOrganization: async (organizationId: string) => {
        if (!organizationId) return { success: true, user: state.user };

        // Deduplication: if already active on this organization, skip redundant network call
        if (currentActiveOrgId === organizationId && state.user?.companySlug) {
            return { success: true, user: state.user };
        }

        try {
            const res = await authClient.organization.setActive({ organizationId });
            if (res?.error) {
                throw new Error(res.error.message || 'Error al cambiar de empresa');
            }

            currentActiveOrgId = organizationId;

            // Clear in-memory + persisted query cache & org cache when switching organizations to prevent cross-tenant data leaks
            invalidateOrgCache();
            try {
                const { queryClient, persister } = await import('@shared/lib/queryClient');
                queryClient.clear();
                await persister.removeClient();
            } catch (err) {
                console.warn('[Auth] Error clearing queryClient on org switch:', err);
            }

            // Refresh ERP profile with new company's RBAC, permissions, and module tree
            const profile = await profileApi.getMe();
            currentSessionId = profile.sessionId ?? null;
            const user = profile as ProfileType;

            batch(() => {
                setState('user', user);
                setState('status', 'authenticated');
            });

            // Reconnect SSE so it subscribes to the new company's room
            disconnect();
            enableReconnect();
            connect(currentSessionId);

            // Sync branding
            if (user.companySlug) {
                brandingActions.loadBrandingForSlug(user.companySlug);
            }

            // Atomic in-memory hydration of modules for the new tenant
            if (Array.isArray(profile.modules)) {
                const { actions: moduleActions } = await import('@shared/store/modules.store');
                moduleActions.setModules(profile.modules, user);
            }

            // Invalidate TanStack Router route loaders & guard cache so active views re-fetch under the new tenant
            try {
                const { router, resetRouterGuardCache } = await import('@/router');
                resetRouterGuardCache();
                router.invalidate();
            } catch {}

            return { success: true, user };
        } catch (error) {
            console.error('[Auth] Failed to switch organization:', error);
            throw error;
        }
    },

    logout: async (notifyServer = true) => {
        currentSessionId = null;
        currentActiveOrgId = null;
        disconnect();

        // 1. Await server sign-out so session cookie is revoked on backend
        if (notifyServer) {
            try {
                await authClient.signOut();
            } catch (err) {
                console.warn('[Auth] Error signing out from server:', err);
            }
        }

        // 1.1 Securely clear in-memory query cache & IndexedDB persisted state
        try {
            const { queryClient, persister } = await import('@shared/lib/queryClient');
            queryClient.clear();
            await persister.removeClient();
        } catch (err) {
            console.warn('[Auth] Error clearing queryClient on logout:', err);
        }

        // 2. Clear state in store and flags
        batch(() => {
            setState('user', null);
            setState('status', 'unauthenticated');
        });
        setSessionFlag(false);

        // Invalidate cached org list
        invalidateOrgCache();

        // Reset tenant branding on global portal (in.zelys.app) so previous company branding doesn't linger
        if (typeof window !== 'undefined' && !getSubdomain()) {
            applyBranding(null);
        }

        // 3. Clear cached modules
        try {
            const { actions: moduleActions } = await import('@shared/store/modules.store');
            moduleActions.clearModules();
        } catch {}

        // 4. Invalidate router route match caches & guard memoization
        try {
            const { router, resetRouterGuardCache } = await import('@/router');
            resetRouterGuardCache();
            router.invalidate();
        } catch {}

        // 5. Notify other tabs via centralized broadcast
        broadcast.emit(BroadcastEvents.AUTH_LOGOUT, undefined, { remoteOnly: true });
    },

    // Legacy cleanup
    cleanupStaleSession: async () => {
        if (state.user) {
            batch(() => {
                setState('user', null);
                setState('status', 'unauthenticated');
            });
            const { actions: moduleActions } = await import('@shared/store/modules.store');
            moduleActions.clearModules();
        }
    },

    // Update user profile in store (for fine-grained reactivity)
    updateUser: (updates: Partial<ProfileType>, shouldBroadcast = true) => {
        if (!state.user) return;
        const updatedUser = { ...state.user, ...updates };
        setState('user', updatedUser);
        if (shouldBroadcast) {
            // Strip SolidJS store proxy / non-serializable fields before BroadcastChannel.postMessage
            broadcast.emit(BroadcastEvents.PROFILE_UPDATE, { user: sanitizeUser(updatedUser) });
        }
    },

    // Session initialization — just call GET /me, cookie is sent automatically.
    // Deduplicated: auth.routes.tsx + router.tsx may call this concurrently.
    initSession: async (): Promise<boolean> => {
        if (state.status === 'authenticated') return true;

        // In-flight dedup: share the same /me request across concurrent callers
        if (initSessionPromise) return initSessionPromise;

        initSessionPromise = (async () => {
            setState('status', 'loading');

            try {
                // A tenant handoff is an opaque, short-lived ticket. It is
                // consumed before loading profile/RBAC so the active org is
                // established on the API session first.
                if (typeof window !== 'undefined') {
                    const url = new URL(window.location.href);
                    const handoff = url.searchParams.get('handoff');
                    if (handoff) {
                        await authApi.consumeTenantHandoff(handoff);
                        url.searchParams.delete('handoff');
                        window.history.replaceState({}, '', url.toString());
                        invalidateOrgCache();
                    }
                }
                // Parallelize profile & org list so post-auth guards hit RAM cache in 0ms
                const [userData, orgListRes] = await Promise.all([
                    profileApi.getMe(),
                    authClient.organization.list().catch(() => null),
                ]);
                if (Array.isArray(orgListRes?.data)) {
                    primeOrgCache(orgListRes.data as BetterAuthOrg[]);
                }
                currentSessionId = userData.sessionId ?? null;
                batch(() => {
                    setState('user', userData as ProfileType);
                    setState('status', 'authenticated');
                });
                setSessionFlag(true);

                // WebSocket
                enableReconnect();
                connect(currentSessionId);

                // Sync branding for sidebar (if entering via zelys.app without subdomain)
                if (userData.companySlug) {
                    brandingActions.loadBrandingForSlug(userData.companySlug);
                }

                // Atomic in-memory hydration of modules (0ms)
                if (Array.isArray(userData.modules)) {
                    const { actions: moduleActions } = await import('@shared/store/modules.store');
                    moduleActions.setModules(userData.modules, userData as ProfileType);
                }

                return true;
            } catch (err) {
                console.warn('[auth.store] initSession failed:', err);
                currentSessionId = null;
                setState('status', 'unauthenticated');
                setSessionFlag(false);
                return false;
            } finally {
                initSessionPromise = null;
            }
        })();

        return initSessionPromise;
    },

    /**
     * Ensures an authenticated session is active.
     * Fast-paths if already authenticated in memory; checks cross-subdomain session hint
     * (shared parent-domain cookie or localStorage) before performing a network call.
     * Returns the authenticated user or null.
     */
    ensureSession: async (options?: { forceCheck?: boolean }): Promise<ProfileType | null> => {
        if (state.status === 'authenticated' && state.user) {
            return state.user;
        }
        if (!options?.forceCheck && !hasSessionHint()) {
            return null;
        }
        const restored = await actions.initSession();
        return restored ? state.user : null;
    },

    // Refresh user session/profile data from server (silently in background)
    refreshSession: async (): Promise<boolean> => {
        try {
            const userData = await profileApi.getMe();
            // Store is reactively updated, keeping the currentSessionId and authenticated status intact
            setState('user', userData as ProfileType);
            if (Array.isArray(userData.modules)) {
                const { actions: moduleActions } = await import('@shared/store/modules.store');
                moduleActions.setModules(userData.modules, userData as ProfileType);
            }
            return true;
        } catch (error) {
            console.error('[Auth] Failed to refresh session:', error);
            return false;
        }
    },

    // Initialize global listeners
    initStore: () => {
        if (typeof window === 'undefined') return;
        if (storeInitialized) return;
        storeInitialized = true;

        // Initialize centralized cross-tab broadcast channel before registering handlers
        broadcast.init();

        // Single deduplicated remote-logout handler shared by storage & BroadcastChannel
        let handlingRemoteLogout = false;
        const handleRemoteLogout = async () => {
            if (handlingRemoteLogout) return;
            handlingRemoteLogout = true;
            try {
                currentSessionId = null;
                currentActiveOrgId = null;
                invalidateOrgCache();
                setSessionFlag(false);
                // Only set status — don't clear user (causes sidebar flash).
                // The full-page reload below will reset all in-memory stores anyway.
                setState('status', 'unauthenticated');
                disconnect();
                try {
                    const { resetRouterGuardCache } = await import('@/router');
                    resetRouterGuardCache();
                } catch {}
                try {
                    const { queryClient, persister } = await import('@shared/lib/queryClient');
                    queryClient.clear();
                    await persister.removeClient();
                } catch {}
                if (!window.location.pathname.startsWith('/login')) {
                    window.location.href = '/login';
                }
            } finally {
                handlingRemoteLogout = false;
            }
        };

        // Storage event (other tab logged out)
        window.addEventListener('storage', (e: StorageEvent) => {
            if (e.key === SESSION_FLAG_KEY && e.newValue !== 'true') {
                void handleRemoteLogout();
            }
        });

        // WS: real-time profile update from another tab/device
        // sse.store dispatches CustomEvents for every incoming WS message.
        // Accept both `userId` and `id` (Better Auth & profile.service payload compatibility).
        window.addEventListener('user:profile_updated', (e: Event) => {
            const detail = (e as CustomEvent).detail ?? {};
            const targetUserId = detail.userId ?? detail.id;
            if (!state.user || targetUserId === undefined || String(state.user.id) !== String(targetUserId)) return;
            const { username, email, name, image } = detail;
            // Granular update — SolidJS only re-renders components that read these specific fields
            if (username !== undefined) setState('user', 'username', username);
            if (email !== undefined) setState('user', 'email', email);
            if (name !== undefined) setState('user', 'name', name);
            if (image !== undefined) setState('user', 'image', image);
        });

        // WS: real-time RBAC/permissions update from the server
        window.addEventListener('user:rbac_changed', (e: Event) => {
            const { userId } = (e as CustomEvent).detail ?? {};
            if (!state.user || String(state.user.id) !== String(userId)) return;
            if (import.meta.env.DEV) console.log('[Auth] RBAC permissions updated. Refreshing store...');
            void actions.refreshSession().then(async () => {
                try {
                    const { router, resetRouterGuardCache } = await import('@/router');
                    resetRouterGuardCache();
                    await router.invalidate();
                } catch {}
            });
        });

        // Real-time SaaS subscription update (SSE + cross-tab BroadcastChannel)
        const handleSubscriptionUpdated = () => {
            if (!state.user) return;
            void actions.refreshSession().then(async () => {
                try {
                    const { queryClient } = await import('@shared/lib/queryClient');
                    await queryClient.invalidateQueries({ queryKey: ['saas', 'subscription'] });
                } catch {}
                try {
                    const { router, resetRouterGuardCache } = await import('@/router');
                    resetRouterGuardCache();
                    await router.invalidate();
                } catch {}
            });
        };
        window.addEventListener('company:subscription_updated', handleSubscriptionUpdated);
        broadcast.on(BroadcastEvents.SUBSCRIPTION_UPDATED, handleSubscriptionUpdated);

        // WS: real-time email verification from another device
        window.addEventListener('user:email_verified', (e: Event) => {
            const { userId } = (e as CustomEvent).detail ?? {};
            if (!state.user || String(state.user.id) !== String(userId)) return;
            if (import.meta.env.DEV) console.log('[Auth] Email verified on another device. Refreshing store...');
            actions.refreshSession();
        });

        // Cross-tab sync via centralized broadcast store (P0-4: replaces separate auth_sync BroadcastChannel)
        broadcast.on(BroadcastEvents.AUTH_LOGOUT, () => {
            void handleRemoteLogout();
        });

        broadcast.on(BroadcastEvents.AUTH_LOGIN, async (data) => {
            if (!data?.user) return;
            currentSessionId = data.sessionId ?? null;
            batch(() => {
                setState('user', data.user);
                setState('status', 'authenticated');
            });
            setSessionFlag(true);
            invalidateOrgCache();
            enableReconnect();
            connect(currentSessionId);
            import('@shared/store/modules.store')
                .then((m) => m.actions.fetchModules())
                .catch(() => {});
            // Navigate or refresh selector/hub if still on the login page
            if (window.location.pathname.startsWith('/login')) {
                const { isGlobalPortalHost, resolveSlugFromHost } = await import('@app/schema/utils');
                const safePath = getSafeRedirectPath(window.location.search);
                const isGlobal = isGlobalPortalHost(window.location.hostname);
                const currentSlug = resolveSlugFromHost(window.location.hostname);
                const decision = await resolvePostAuthRouting(
                    data.user,
                    isGlobal,
                    currentSlug,
                    safePath,
                    window.location.pathname,
                );
                if (decision.action === 'redirect-tenant') {
                    const organizations = await authClient.organization.list();
                    const organization = organizations.data?.find((item) => item.slug === decision.slug);
                    if (organization?.slug) {
                        const handoff = await authApi.requestTenantHandoff(organization.id, organization.slug);
                        window.location.href = buildHandoffTargetUrl(handoff.redirectUrl, safePath);
                        return;
                    }
                } else if (decision.action === 'stay') {
                    window.location.href = safePath;
                    return;
                }
                // For show-selector, no-organizations, or no-access, re-run route guards so Login renders the updated state
                try {
                    const { router } = await import('@/router');
                    await router.invalidate();
                } catch {
                    window.location.reload();
                }
            }
        });

        // Centralized broadcast store (profile updates from other tabs via BroadcastChannel)
        broadcast.on(BroadcastEvents.PROFILE_UPDATE, (data) => {
            if (data?.user && state.user) {
                // Granular updates only — DO NOT spread/replace the whole user object
                if (data.user.username !== undefined) setState('user', 'username', data.user.username);
                if (data.user.email !== undefined) setState('user', 'email', data.user.email);
                if (data.user.name !== undefined) setState('user', 'name', data.user.name);
                if (data.user.image !== undefined) setState('user', 'image', data.user.image);
            }
        });

        // WS: session revocation — if MY session is revoked from another tab/browser, log out.
        // sse.store dispatches this as a CustomEvent when the backend sends user:session_revoked.
        window.addEventListener('user:session_revoked', ((e: CustomEvent) => {
            const { sessionId } = e.detail ?? {};
            if (sessionId && sessionId === currentSessionId) {
                // MY session was revoked by another device — force single-flight logout
                void actions.handleUnauthorizedDrop();
            }
            // For other sessions: SessionsSection.tsx handles the list refresh via its own listener
        }) as EventListener);

        // GLOBAL 401 AUTHORIZATION DROP
        // Triggered by either the WebSocket closing with 4001/1008 or the Eden API fetcher getting a 401.
        window.addEventListener('auth:unauthorized', () => {
            console.warn('[Auth] Detected 401 drop. Executing clean single-flight auto-logout...');
            void actions.handleUnauthorizedDrop();
        });
    }
};

// --- GETTERS (Selectors) ---

const allowedModulesMemo = createRoot(() =>
    createMemo(() => resolveAllowedModulesFromFeatures(state.user?.features || {}))
);

const canModuleAction = (module: RbacModule, action?: string): boolean => {
    const u = state.user;
    if (!u || !isUsableSubscriptionStatus(u.planStatus)) return false;
    if (!allowedModulesMemo().has(module)) return false;
    if (u.roles?.includes(SYSTEM_ROLES.SUPERADMIN)) return true;
    if (!action) {
        return Boolean(u.permissions?.some(p => p.startsWith(`${module}.`)));
    }
    return u.permissions?.includes(`${module}.${action}`) || false;
};

export const useAuth = () => {
    return {
        user: () => state.user,
        isAuthenticated: () => state.status === 'authenticated',
        isLoading: () => state.status === 'loading',
        mustChangePassword: () => Boolean(state.user?.mustChangePassword),
        plan: () => state.user?.plan || 'free',
        planName: () => state.user?.planName ?? null,
        planStatus: () => state.user?.planStatus || 'ACTIVE',
        planPeriodEnd: () => state.user?.planPeriodEnd ?? null,
        gracePeriodEndsAt: () => state.user?.gracePeriodEndsAt ?? null,
        isSubscriptionUsable: () => isUsableSubscriptionStatus(state.user?.planStatus),
        features: () => state.user?.features || {},
        hasFeature: (featureCode: string): boolean => {
            const val = state.user?.features?.[featureCode];
            if (typeof val === 'boolean') return val;
            if (typeof val === 'number') return val > 0 || val === -1;
            return false;
        },
        canAccessModule: (module: RbacModule): boolean => canModuleAction(module),
        hasPermission: (perm: AnyPermissionSlug) => {
            const u = state.user;
            if (!u || !isUsableSubscriptionStatus(u.planStatus)) return false;
            if (u.roles?.includes(SYSTEM_ROLES.SUPERADMIN)) return true;
            return u.permissions?.includes(perm) || false;
        },
        isAdmin: () => state.user?.roles?.includes(SYSTEM_ROLES.SUPERADMIN) || false,
        hasRole: (role: string) => state.user?.roles?.includes(role) || false,
        canRead: (module: RbacModule) => canModuleAction(module, 'read'),
        canAdd: (module: RbacModule) => canModuleAction(module, 'create'),
        canEdit: (module: RbacModule) => canModuleAction(module, 'update'),
        canDelete: (module: RbacModule) => canModuleAction(module, 'delete'),
        canRestore: (module: RbacModule) => canModuleAction(module, 'restore'),
        canDestroy: (module: RbacModule) => canModuleAction(module, 'destroy'),
        can: <M extends RbacModule>(module: M, action: ActionsForModule<M>) => canModuleAction(module, action),
    };
};
