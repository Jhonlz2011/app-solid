import { createRoute, redirect, lazyRouteComponent } from '@tanstack/solid-router';
import AuthLayout from '@layout/AuthLayout';
import Login from './pages/Login';
import type { RoutingDecision } from './utils/resolve-routing';

export const createAuthRoutes = (rootRoute: any) => {
    const authRoute = createRoute({
        getParentRoute: () => rootRoute,
        id: 'auth-layout',
        beforeLoad: async ({ location }): Promise<{ postAuthDecision?: RoutingDecision }> => {
            // Allow invitation acceptance, email verification, password recovery & create-company (which has its own auth guard)
            if (
                location.pathname.includes('/accept-invitation') ||
                location.pathname.includes('/verify-email') ||
                location.pathname.includes('/reset-password') ||
                location.pathname.includes('/forgot-password') ||
                location.pathname.startsWith('/create-company')
            ) {
                return { postAuthDecision: undefined };
            }

            const { actions } = await import('./store/auth.store');
            const params = new URLSearchParams(
                typeof location.search === 'string'
                    ? location.search
                    : (typeof window !== 'undefined' ? window.location.search : ''),
            );
            const hasAuthSignalParam = params.has('session') || params.has('handoff');
            const user = await actions.ensureSession({ forceCheck: hasAuthSignalParam });
            if (!user) return { postAuthDecision: undefined };

            // If an authenticated user with an existing company visits /register, route to /create-company
            if (location.pathname.includes('/register') && user.companySlug) {
                throw redirect({ to: '/create-company' });
            }

            const { runPostAuthGuard } = await import('./utils/resolve-routing');
            const decision = await runPostAuthGuard({
                user,
                targetCandidate: location.search,
                currentPathname: location.pathname,
                isAuthPage: true,
                switchOrg: actions.switchOrganization,
            });

            return { postAuthDecision: decision };
        },
        component: AuthLayout,
    });

    const loginRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'login',
        validateSearch: (search: Record<string, unknown>) => {
            return {
                redirect: (search.redirect as string) || undefined,
                email: (search.email as string) || undefined,
                showSelector: search.showSelector === 'true' || search.showSelector === true || undefined,
                error: (search.error as string) || undefined,
                error_description: (search.error_description as string) || undefined,
            };
        },
        component: Login,
    });

    const registerRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'register',
        validateSearch: (search: Record<string, unknown>) => {
            return {
                plan: (search.plan as string) || undefined,
                error: (search.error as string) || undefined,
                error_description: (search.error_description as string) || undefined,
            };
        },
        component: lazyRouteComponent(() => import('./pages/Register')),
    });

    const verifyEmailRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'verify-email',
        validateSearch: (search: Record<string, unknown>) => {
            return {
                token: (search.token as string) || undefined,
                email: (search.email as string) || undefined,
                slug: (search.slug as string) || undefined,
                flow: (search.flow as string) || undefined,
            };
        },
        beforeLoad: async ({ search }) => {
            // Always allow loading when verifying a token or confirming a 2-step email change
            if (search?.token || search?.flow) return;

            const { useAuth } = await import('./store/auth.store');
            const auth = useAuth();
            if (auth.isAuthenticated() && auth.user()?.emailVerified === true) {
                throw redirect({ to: '/dashboard' });
            }
        },
        component: lazyRouteComponent(() => import('./pages/VerifyEmail')),
    });

    const acceptInvitationRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'accept-invitation',
        validateSearch: (search: Record<string, unknown>) => {
            return {
                token: (search.token as string) || undefined,
                email: (search.email as string) || undefined,
                existing: search.existing === '1' || search.existing === 'true' || search.existing === true || undefined,
            };
        },
        component: lazyRouteComponent(() => import('./pages/AcceptInvitation')),
    });

    const forgotPasswordRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'forgot-password',
        component: lazyRouteComponent(() => import('./pages/ForgotPassword')),
    });

    const resetPasswordRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'reset-password',
        validateSearch: (search: Record<string, unknown>) => {
            return {
                token: (search.token as string) || undefined,
            };
        },
        component: lazyRouteComponent(() => import('./pages/ResetPassword')),
    });

    const createCompanyRoute = createRoute({
        getParentRoute: () => authRoute,
        path: 'create-company',
        validateSearch: (search: Record<string, unknown>) => {
            return {
                plan: (search.plan as string) || undefined,
            };
        },
        beforeLoad: async () => {
            const { actions } = await import('./store/auth.store');
            const user = await actions.ensureSession({ forceCheck: true });
            if (!user) {
                throw redirect({
                    to: '/login',
                    search: { redirect: '/create-company' },
                });
            }
            if (user.emailVerified === false) {
                throw redirect({ to: '/verify-email', search: {} });
            }
        },
        component: lazyRouteComponent(() => import('./pages/CreateCompany')),
    });

    return authRoute.addChildren([
        loginRoute,
        registerRoute,
        createCompanyRoute,
        verifyEmailRoute,
        acceptInvitationRoute,
        forgotPasswordRoute,
        resetPasswordRoute,
    ]);
};
