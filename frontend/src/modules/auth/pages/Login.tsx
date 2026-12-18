import { Component, Show, createSignal, createEffect, For } from 'solid-js';
import { toast } from 'solid-sonner';
import { useNavigate, useSearch, useRouteContext } from '@tanstack/solid-router';
import { createForm } from '@tanstack/solid-form';
import { AuthLoginSchema, type AuthLoginFormData } from '@app/schema/frontend';
import { API_ERROR_CODES } from '@app/schema/errors';
import type { DiscoverTenantItemType } from '@app/schema/dto';
import { actions, useAuth } from '@modules/auth/store/auth.store';
import { authApi } from '../api/auth.api';
import { useBranding } from '../store/branding.store';
import { ApiError, getFriendlyErrorMessage } from '@shared/utils/api-errors';
import { isGlobalPortalHost, resolveSlugFromHost, buildTenantUrl } from '@app/schema/utils';
import { resolvePostAuthRouting, getSafeRedirectPath, executeAuthNavigation, buildHandoffTargetUrl } from '../utils/resolve-routing';
import TextField from '@form/TextField';
import Button from '@form/Button';
import AuthCard from '../components/AuthCard';
import Turnstile, { type TurnstileHandle } from '@shared/ui/Turnstile';
import OAuthButtons from '../components/OAuthButtons';
import { MailIcon } from '@icons/MailIcon';
import { LockIcon } from '@icons/LockIcon';
import { BuildingIcon } from '@icons/BuildingIcon';
import { LogoutIcon } from '@icons/LogoutIcon';

const Login: Component = () => {
  const navigate = useNavigate();
  const search = useSearch({ from: '/auth-layout/login' });
  const context = useRouteContext({ from: '/auth-layout/login' });
  const branding = useBranding();
  const auth = useAuth();

  const isGlobalPortal = () => typeof window !== 'undefined' && isGlobalPortalHost(window.location.hostname);

  // UI state
  const [showTenants, setShowTenants] = createSignal(false);
  const [noAccessSlug, setNoAccessSlug] = createSignal<string | null>(null);
  const [noOrganizations, setNoOrganizations] = createSignal(false);
  const [discoveredTenants, setDiscoveredTenants] = createSignal<DiscoverTenantItemType[]>([]);
  const [loadingTenants, setLoadingTenants] = createSignal(false);
  const [unverifiedEmailHint, setUnverifiedEmailHint] = createSignal<string | null>(null);

  // Two-factor challenge state
  const [twoFactorRequired, setTwoFactorRequired] = createSignal(false);
  const [twoFactorMode, setTwoFactorMode] = createSignal<'totp' | 'backup'>('totp');
  const [twoFactorCode, setTwoFactorCode] = createSignal('');
  const [twoFactorAccountHint, setTwoFactorAccountHint] = createSignal('');
  const [trustDevice, setTrustDevice] = createSignal(false);
  const [verifyingTwoFactor, setVerifyingTwoFactor] = createSignal(false);

  let turnstileRef: TurnstileHandle | undefined;
  let twoFactorInputRef: HTMLInputElement | undefined;

  createEffect(() => {
    if (twoFactorRequired()) {
      queueMicrotask(() => twoFactorInputRef?.focus());
    }
  });

  // 1. Reactive check for OAuth/redirect error passed in search params (works across SPA updates too)
  let lastHandledError: string | undefined;
  createEffect(() => {
    const errorParam = search()?.error;
    if (!errorParam || errorParam === lastHandledError) return;
    lastHandledError = errorParam;
    const normalizedErr = errorParam.trim().toLowerCase();
    const message = normalizedErr === 'signup_disabled' && branding.tenant()
      ? 'No tienes una cuenta registrada para esta empresa. Solicita una invitación a tu administrador.'
      : getFriendlyErrorMessage(errorParam, 'No se pudo completar el inicio de sesión.');
    toast.error(message);
    navigate({
      to: '/login',
      search: (prev: any) => {
        const next = { ...prev };
        delete next.error;
        delete next.error_description;
        return next;
      },
      replace: true,
    });
  });

  // 2. Reactive sync with postAuthDecision evaluated by authRoute.beforeLoad (handles initial load & cross-tab invalidation)
  createEffect(() => {
    const postAuth = context()?.postAuthDecision;
    if (!postAuth) return;

    if (postAuth.action === 'no-organizations') {
      setNoOrganizations(true);
      setShowTenants(false);
      setNoAccessSlug(null);
      return;
    }

    if (postAuth.action === 'no-access') {
      setNoAccessSlug(postAuth.currentSlug);
      setNoOrganizations(false);
    }

    if ('tenants' in postAuth && Array.isArray(postAuth.tenants) && postAuth.tenants.length > 0) {
      setDiscoveredTenants(postAuth.tenants);
      setShowTenants(true);
      setNoOrganizations(false);
    }
  });

  const handleSwitchAccountLogout = async () => {
    setLoadingTenants(true);
    try {
      await actions.logout(true);
      setShowTenants(false);
      setNoAccessSlug(null);
      setNoOrganizations(false);
      setDiscoveredTenants([]);
      turnstileRef?.reset();
    } finally {
      setLoadingTenants(false);
    }
  };

  const handleSelectTenant = async (tenant: DiscoverTenantItemType) => {
    setLoadingTenants(true);
    try {
      const safePath = getSafeRedirectPath(search());
      const handoff = await authApi.requestTenantHandoff(tenant.organizationId, tenant.slug);
      window.location.href = buildHandoffTargetUrl(handoff.redirectUrl, safePath);
    } catch (err: any) {
      toast.error(getFriendlyErrorMessage(err, 'Error al seleccionar empresa'));
    } finally {
      setLoadingTenants(false);
    }
  };

  const completePostLoginNavigation = async (user: { companySlug?: string | null }) => {
    const safePath = getSafeRedirectPath(search());
    const isGlobal = isGlobalPortalHost(window.location.hostname);
    const currentSlug = resolveSlugFromHost(window.location.hostname);
    const decision = await resolvePostAuthRouting(user, isGlobal, currentSlug, safePath);

    const navigated = await executeAuthNavigation(decision, {
      safePath,
      switchOrg: actions.switchOrganization,
    });

    if (!navigated) {
      if (decision.action === 'no-organizations') {
        setNoOrganizations(true);
        setShowTenants(false);
        setNoAccessSlug(null);
        return;
      }
      if (decision.action === 'no-access') {
        setNoAccessSlug(decision.currentSlug);
        setNoOrganizations(false);
        toast.error('Acceso denegado a este espacio de trabajo.');
      }
      if ('tenants' in decision && decision.tenants.length > 0) {
        setDiscoveredTenants(decision.tenants);
        setShowTenants(true);
        setNoOrganizations(false);
      }
    }
  };

  const submitTwoFactorCode = async (overrideCode?: string) => {
    if (verifyingTwoFactor()) return;
    const code = (overrideCode ?? twoFactorCode()).trim();
    if (!code) {
      toast.error(twoFactorMode() === 'backup' ? 'Ingresa un código de respaldo' : 'Ingresa el código de 6 dígitos');
      return;
    }

    setVerifyingTwoFactor(true);
    try {
      const res = await actions.completeTwoFactorLogin({
        code,
        mode: twoFactorMode(),
        trustDevice: trustDevice(),
      });
      setTwoFactorRequired(false);
      setTwoFactorCode('');
      await completePostLoginNavigation(res.user);
    } catch (err) {
      toast.error(getFriendlyErrorMessage(err, 'Código de verificación inválido'));
      setTwoFactorCode('');
      queueMicrotask(() => twoFactorInputRef?.focus());
    } finally {
      setVerifyingTwoFactor(false);
    }
  };

  const handleTwoFactorSubmit = async (e: Event) => {
    e.preventDefault();
    await submitTwoFactorCode();
  };

  const initialEmail = () => search()?.email || '';

  const form = createForm(() => ({
    defaultValues: {
      email: initialEmail(),
      password: '',
    } as AuthLoginFormData,
    validators: {
      onChange: AuthLoginSchema,
      onSubmit: AuthLoginSchema,
    },
    onSubmit: async ({ value }) => {
      setUnverifiedEmailHint(null);
      try {
        const turnstileToken = await turnstileRef!.getToken();
        const res = await actions.login({
          email: value.email,
          password: value.password,
          turnstileToken,
        });

        if (res.requiresTwoFactor) {
          setTwoFactorAccountHint(value.email.trim());
          setTwoFactorRequired(true);
          setTwoFactorMode('totp');
          setTwoFactorCode('');
          toast.info('Ingresa el código de tu aplicación de autenticación para continuar.');
          return;
        }

        await completePostLoginNavigation(res.user);
      } catch (err) {
        setShowTenants(false);
        setNoAccessSlug(null);
        setDiscoveredTenants([]);
        turnstileRef?.reset();

        const isUnverified =
          (err instanceof ApiError && err.code === API_ERROR_CODES.EMAIL_NOT_VERIFIED) ||
          (err instanceof Error && err.message.toLowerCase().includes('verificar tu correo'));

        if (isUnverified) {
          const candidate = value.email.trim();
          setUnverifiedEmailHint(candidate.includes('@') ? candidate : '');
        }
        toast.error(getFriendlyErrorMessage(err, 'Error al iniciar sesión'));
      }
    },
  }));

  const showingBlockingState = () =>
    showTenants()
    || twoFactorRequired()
    || noOrganizations()
    || Boolean(noAccessSlug() && discoveredTenants().length === 0);

  return (
    <AuthCard class="@container">
      {/* ── Logo / Brand ── */}
      <div class="flex flex-col items-center @sm:flex-row gap-4 mb-3">
        <div class="shrink-0">
          <Show
            when={branding.tenant()?.logoUrl}
            fallback={
              <Show
                when={branding.tenant()}
                fallback={
                  <div class="size-16 rounded-2xl overflow-hidden ring-1 ring-border/50 bg-primary/5 flex items-center justify-center p-2.5 transition-transform hover:scale-105 duration-300">
                    <img
                      src="/icons/logo-blank-192x192.png"
                      alt="Zelys"
                      class="size-full object-contain"
                    />
                  </div>
                }
              >
                <div class="size-16 rounded-2xl flex items-center justify-center shadow-md bg-primary transition-transform hover:scale-105 duration-300">
                  <span class="text-white font-bold text-2xl drop-shadow-sm">
                    {(branding.tenant()?.tradeName || branding.tenant()?.businessName || 'Z').charAt(0).toUpperCase()}
                  </span>
                </div>
              </Show>
            }
          >
            <div class="size-14 rounded-2xl overflow-hidden shadow-md ring-1 ring-border/50 p-1 bg-card-alt flex items-center justify-center transition-transform hover:scale-105 duration-300">
              <img
                src={branding.tenant()?.logoUrl!}
                alt={`Logo de ${branding.tenant()?.tradeName || branding.tenant()?.businessName || 'Zelys'}`}
                class="size-full object-contain"
              />
            </div>
          </Show>
        </div>

        {/* Title + subtitle */}
        <div class="text-center @sm:text-left min-w-0">
          <h1 class="text-xl sm:text-2xl font-bold text-heading tracking-tight">
            {branding.tenant()?.tradeName || branding.tenant()?.businessName || 'Iniciar sesión'}
          </h1>
          <p class="text-xs sm:text-sm text-muted mt-0.5">
            {branding.tenant() ? 'Portal Corporativo de Acceso' : 'Ingresa tus credenciales para continuar'}
          </p>
        </div>
      </div>

      {/* ── Decorative separator ── */}
      <div class="flex items-center gap-3 mb-3">
        <div class="flex-1 h-px bg-linear-to-r from-transparent to-border" />
        <div class="size-1 rounded-full bg-border-strong" />
        <div class="flex-1 h-px bg-linear-to-l from-transparent to-border" />
      </div>

      {/* ── Main Login Form (kept mounted with CSS hidden so Turnstile survives 2FA "Volver" cleanly) ── */}
      <div classList={{ hidden: showingBlockingState() }}>
        <form
          id="login-form"
          onSubmit={(e) => {
            e.preventDefault();
            e.stopPropagation();
            form.handleSubmit();
          }}
          class="flex flex-col gap-y-6"
          novalidate
        >
          {/* Contextual inline alert when user has not verified email yet */}
          <Show when={unverifiedEmailHint() !== null}>
            <div class="p-3.5 rounded-xl bg-warning/10 border border-warning/30 text-left space-y-2 animate-in fade-in duration-200">
              <p class="text-xs font-semibold text-heading">
                Tu correo electrónico aún no está verificado
              </p>
              <p class="text-xs text-muted leading-relaxed">
                Revisa tu bandeja de entrada o solicita un nuevo enlace de confirmación para activar tu acceso.
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                radius="xl"
                icon={<MailIcon class="size-3.5" />}
                onClick={() =>
                  navigate({
                    to: '/verify-email',
                    search: { email: unverifiedEmailHint() || undefined },
                  })
                }
              >
                Verificar o reenviar correo
              </Button>
            </div>
          </Show>

          {/* Email / Username */}
          <form.Field name="email">
            {(field) => (
              <TextField.Root field={field}>
                <TextField.Label>Usuario o correo electrónico *</TextField.Label>
                <TextField.Input
                  id="login-email"
                  type="text"
                  required
                  placeholder="nombre@empresa.com"
                  autocomplete="username"
                  leftIcon={<MailIcon class="size-4 text-muted" />}
                />
                <TextField.ErrorMessage />
              </TextField.Root>
            )}
          </form.Field>

          {/* Password with "¿Olvidaste tu contraseña?" on the label row */}
          <form.Field name="password">
            {(field) => (
              <TextField.Root field={field}>
                <TextField.Label
                  badge={
                    <a
                      href="/forgot-password"
                      class="text-xs text-muted hover:text-primary transition-colors select-none"
                      onClick={(e) => { e.preventDefault(); navigate({ to: '/forgot-password' }); }}
                    >
                      ¿Olvidaste tu contraseña?
                    </a>
                  }
                >
                  Contraseña *
                </TextField.Label>
                <TextField.PasswordInput
                  id="login-password"
                  required
                  placeholder="••••••••"
                  autocomplete="current-password"
                  leftIcon={<LockIcon class="size-4 text-muted" />}
                />
                <TextField.ErrorMessage />
              </TextField.Root>
            )}
          </form.Field>

          {/* Cloudflare Turnstile (on-demand invisible / interaction-only) */}
          <Turnstile
            action="login"
            ref={(handle) => { turnstileRef = handle; }}
          />

          {/* Submit Button */}
          <form.Subscribe
            selector={(state) => ({ isSubmitting: state.isSubmitting })}
            children={(state) => (
              <Button
                type="submit"
                fullWidth
                size="md"
                radius="xl"
                class="font-semibold cursor-pointer"
                disabled={state().isSubmitting}
                loading={state().isSubmitting}
                loadingText="Accediendo…"
              >
                Iniciar sesión
              </Button>
            )}
          />

          {/* ── OAuth Social Providers ── */}
          <div class="relative flex items-center justify-center my-0.5">
            <div class="grow border-t border-border/80" />
            <span class="px-3 text-[11px] text-muted font-medium uppercase tracking-wider">o continúa con</span>
            <div class="grow border-t border-border/80" />
          </div>

          <OAuthButtons
            redirectPath={getSafeRedirectPath(search())}
            allowSignUp={isGlobalPortal() && !branding.tenant()}
          />

          <Show when={!branding.tenant()}>
            <p class="text-xs @sm:text-sm text-muted text-center">
              ¿No tienes cuenta?{' '}
              <a
                href="/register"
                class="text-primary hover:text-primary-strong hover:underline font-medium transition-colors"
                onClick={(e) => { e.preventDefault(); navigate({ to: '/register' }); }}
              >
                Regístrate gratis
              </a>
            </p>
          </Show>
        </form>
      </div>

      {/* ── Two-Factor Challenge (TOTP / Backup Code) ── */}
      <Show when={twoFactorRequired() && !showTenants()}>
        <form onSubmit={handleTwoFactorSubmit} class="flex flex-col gap-4 animate-in fade-in duration-300" novalidate>
          <div>
            <h3 class="text-base font-semibold text-heading">Verificación en dos pasos (2FA)</h3>
            <p class="text-xs text-muted mt-0.5">
              {twoFactorMode() === 'totp'
                ? 'Ingresa el código de 6 dígitos generado por tu aplicación de autenticación.'
                : 'Ingresa uno de tus códigos de respaldo de un solo uso.'}
              <Show when={twoFactorAccountHint()}>
                {' '}Cuenta: <strong class="text-heading">{twoFactorAccountHint()}</strong>
              </Show>
            </p>
          </div>

          <div class="flex flex-col gap-1.5">
            <label for="login-2fa-code" class="text-xs font-medium text-heading">
              {twoFactorMode() === 'totp' ? 'Código de autenticación *' : 'Código de respaldo *'}
            </label>
            <input
              ref={twoFactorInputRef}
              id="login-2fa-code"
              type="text"
              inputMode={twoFactorMode() === 'totp' ? 'numeric' : 'text'}
              autocomplete="one-time-code"
              maxLength={twoFactorMode() === 'totp' ? 6 : 24}
              placeholder={twoFactorMode() === 'totp' ? '000000' : 'xxxxx-xxxxx'}
              value={twoFactorCode()}
              onInput={(e) => {
                const raw = e.currentTarget.value;
                if (twoFactorMode() === 'totp') {
                  const digits = raw.replace(/\D/g, '').slice(0, 6);
                  e.currentTarget.value = digits;
                  setTwoFactorCode(digits);
                  if (digits.length === 6 && !verifyingTwoFactor()) {
                    void submitTwoFactorCode(digits);
                  }
                } else {
                  setTwoFactorCode(raw);
                }
              }}
              disabled={verifyingTwoFactor()}
              class="w-full px-3.5 py-2.5 text-center text-base tracking-[0.3em] font-mono rounded-xl border border-border bg-surface text-heading placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary disabled:opacity-60"
            />
          </div>

          <label class="flex items-center gap-2 text-xs text-muted cursor-pointer select-none">
            <input
              type="checkbox"
              checked={trustDevice()}
              onChange={(e) => setTrustDevice(e.currentTarget.checked)}
              class="rounded border-border text-primary focus:ring-primary/30"
            />
            Confiar en este dispositivo durante 30 días
          </label>

          <Button
            type="submit"
            fullWidth
            loading={verifyingTwoFactor()}
            loadingText="Verificando código…"
          >
            Verificar y continuar
          </Button>

          <div class="flex items-center justify-between text-xs pt-1">
            <button
              type="button"
              class="text-primary hover:underline cursor-pointer"
              onClick={() => {
                setTwoFactorMode((prev) => (prev === 'totp' ? 'backup' : 'totp'));
                setTwoFactorCode('');
                queueMicrotask(() => twoFactorInputRef?.focus());
              }}
            >
              {twoFactorMode() === 'totp' ? 'Usar código de respaldo' : 'Usar código de la app'}
            </button>

            <button
              type="button"
              class="text-muted hover:text-heading cursor-pointer"
              onClick={() => {
                setTwoFactorRequired(false);
                setTwoFactorCode('');
                turnstileRef?.reset();
              }}
            >
              Volver
            </button>
          </div>
        </form>
      </Show>

      {/* ── No Active Organizations State (authenticated on global portal with 0 active memberships) ── */}
      <Show when={noOrganizations() && !showTenants() && !noAccessSlug()}>
        <div class="flex flex-col items-center text-center gap-4 py-2 animate-in fade-in duration-300">
          <div class="size-12 rounded-full bg-primary/10 text-primary flex items-center justify-center">
            <BuildingIcon class="size-6" />
          </div>
          <div class="space-y-1.5">
            <h3 class="text-base font-semibold text-heading">No perteneces a ninguna empresa activa</h3>
            <p class="text-xs text-muted leading-relaxed">
              Tu cuenta <Show when={auth.user()?.email}><strong>({auth.user()?.email})</strong> </Show>
              no tiene espacios de trabajo activos en este momento. Puedes crear tu propia empresa o esperar una invitación.
            </p>
          </div>
          <Show when={(auth.user()?.pendingInvitationsCount ?? 0) > 0}>
            <div class="w-full p-3 rounded-xl bg-primary/5 border border-primary/20 text-left text-xs text-heading">
              Tienes <strong>{auth.user()?.pendingInvitationsCount}</strong>{' '}
              {(auth.user()?.pendingInvitationsCount ?? 0) === 1 ? 'invitación pendiente' : 'invitaciones pendientes'}.
              Revisa tu correo electrónico para aceptarla.
            </div>
          </Show>
          <div class="flex flex-col gap-2 w-full">
            <Button
              fullWidth
              radius="xl"
              icon={<BuildingIcon class="size-4" />}
              onClick={() => navigate({ to: '/create-company' })}
            >
              Crear mi propia empresa
            </Button>
            <Button
              variant="outline"
              fullWidth
              radius="xl"
              loading={loadingTenants()}
              icon={<LogoutIcon class="size-4" />}
              onClick={handleSwitchAccountLogout}
            >
              Cambiar de cuenta (Cerrar sesión)
            </Button>
          </div>
        </div>
      </Show>

      {/* ── No Access State (authenticated on a subdomain without membership & 0 orgs) ── */}
      <Show when={Boolean(noAccessSlug()) && !showTenants()}>
        <div class="flex flex-col items-center text-center gap-4 py-2 animate-in fade-in duration-300">
          <div class="size-12 rounded-full bg-danger/10 text-danger flex items-center justify-center font-bold text-lg">
            !
          </div>
          <div>
            <h3 class="text-base font-semibold text-heading">Sin acceso a este espacio</h3>
            <p class="text-xs text-muted mt-1 leading-relaxed">
              Tu cuenta <Show when={auth.user()?.email}><strong>({auth.user()?.email})</strong> </Show>
              no tiene acceso activo a <strong>{noAccessSlug()}.zelys.app</strong> (puede haber sido desvinculada o suspendida). Solicita una invitación al administrador o ingresa al portal principal.
            </p>
          </div>
          <div class="flex flex-col gap-2 w-full">
            <Button
              fullWidth
              onClick={() => {
                window.location.href = buildTenantUrl('', '/login');
              }}
            >
              Ir al portal principal de Zelys
            </Button>
            <Button
              variant="outline"
              fullWidth
              loading={loadingTenants()}
              icon={<LogoutIcon class="size-4" />}
              onClick={handleSwitchAccountLogout}
            >
              Cambiar de cuenta (Cerrar sesión)
            </Button>
          </div>
        </div>
      </Show>

      {/* ── Tenant Selector (post-auth multi-empresa or no-access with other orgs) ── */}
      <Show when={showTenants()}>
        <div class="flex flex-col gap-4 animate-in fade-in duration-300">
          <div>
            <h3 class="text-base font-semibold text-heading">
              {noAccessSlug() ? 'Tus empresas disponibles' : 'Selecciona una empresa'}
            </h3>
            <p class="text-xs text-muted mt-0.5">
              {noAccessSlug()
                ? `No tienes acceso a ${noAccessSlug()}.zelys.app. Elige una de tus organizaciones activas:`
                : 'Tu usuario pertenece a varias organizaciones. Selecciona para continuar:'}
            </p>
          </div>

          <div class="flex flex-col gap-2 max-h-64 overflow-y-auto pr-1">
            <For each={discoveredTenants()}>
              {(tenant) => (
                <button
                  type="button"
                  disabled={loadingTenants()}
                  onClick={() => handleSelectTenant(tenant)}
                  class="flex items-center gap-3.5 p-3 rounded-xl border border-border bg-card-alt hover:bg-card hover:border-primary/50 text-left transition-all duration-200 hover:shadow-sm cursor-pointer group disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <div
                    class="size-10 rounded-lg flex items-center justify-center overflow-hidden shrink-0 transition-colors"
                    classList={{
                      'bg-primary/10 group-hover:bg-primary/20': !tenant.logoUrl,
                    }}
                  >
                    <Show
                      when={tenant.logoUrl}
                      fallback={<BuildingIcon class="size-5 text-primary" />}
                    >
                      <img src={tenant.logoUrl!} alt="Logo" class="size-full object-contain" />
                    </Show>
                  </div>
                  <div class="grow min-w-0">
                    <h4 class="text-sm font-semibold text-heading truncate group-hover:text-primary transition-colors">
                      {tenant.tradeName || tenant.businessName}
                    </h4>
                    <p class="text-xs text-muted truncate">{tenant.slug}.zelys.app</p>
                  </div>
                  <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" class="size-4 text-muted group-hover:text-primary transition-colors shrink-0">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M8.25 4.5l7.5 7.5-7.5 7.5" />
                  </svg>
                </button>
              )}
            </For>
          </div>

          <div class="flex flex-col gap-2 pt-1">
            <Show when={isGlobalPortal()}>
              <Button
                variant="outline"
                fullWidth
                type="button"
                disabled={loadingTenants()}
                onClick={() => navigate({ to: '/create-company' })}
              >
                + Registrar nueva empresa
              </Button>
            </Show>

            <Button
              variant="ghost"
              size="sm"
              fullWidth
              type="button"
              loading={loadingTenants()}
              icon={<LogoutIcon class="size-4" />}
              onClick={handleSwitchAccountLogout}
            >
              Cambiar de cuenta (Cerrar sesión)
            </Button>
          </div>
        </div>
      </Show>
    </AuthCard>
  );
};

export default Login;
