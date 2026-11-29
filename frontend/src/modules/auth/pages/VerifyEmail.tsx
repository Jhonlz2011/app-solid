import { type Component, createSignal, onMount, onCleanup, createEffect, Switch, Match, Show } from 'solid-js';
import { useSearch, useNavigate } from '@tanstack/solid-router';
import { toast } from 'solid-sonner';
import { authClient } from '@shared/lib/auth-client';
import { actions, useAuth } from '../store/auth.store';
import { useBranding } from '../store/branding.store';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { broadcast, BroadcastEvents } from '@shared/store/broadcast.store';
import { isGlobalPortalHost, resolveSlugFromHost } from '@app/schema/utils';
import {
  resolvePostAuthRouting,
  executeAuthNavigation,
  fetchUserOrganizations,
  invalidateOrgCache,
} from '../utils/resolve-routing';
import Button from '@form/Button';
import { Badge } from '@shared/ui/display/Badge';
import { MailIcon } from '@icons/MailIcon';
import { CheckIcon } from '@icons/CheckIcon';
import { LogoutIcon } from '@icons/LogoutIcon';

/**
 * VerifyEmail — 5-state finite state machine rendered inside AuthLayout:
 *   waiting           → No token in URL. Shows target email, spam hint, "Ya confirmé" & resend button.
 *   verifying         → Token present, verification GET /api/auth/verify-email in flight.
 *   verified          → Account verified (token, SSE, BroadcastChannel, or tab-focus check). Auto-redirects.
 *   change_email_step1 → Step 1 of 2-step email change approved; prompts user to check new email inbox.
 *   error             → Token invalid/expired. Dedicated warning state with prefilled resend CTA.
 */
type VerifyStatus = 'waiting' | 'verifying' | 'verified' | 'change_email_step1' | 'error';

const COOLDOWN_STORAGE_KEY = 'resend_cooldown_until';

const VerifyEmail: Component = () => {
  const search = useSearch({ from: '/auth-layout/verify-email' });
  const navigate = useNavigate();
  const auth = useAuth();
  const branding = useBranding();

  const [status, setStatus] = createSignal<VerifyStatus>('waiting');
  const [errorMessage, setErrorMessage] = createSignal('');
  const [resending, setResending] = createSignal(false);
  const [checkingStatus, setCheckingStatus] = createSignal(false);
  const [countdown, setCountdown] = createSignal(0);
  const [manualEmail, setManualEmail] = createSignal('');

  const token = () => search()?.token;
  const searchEmail = () => search()?.email || '';
  const tenantSlugHint = () => search()?.slug || '';
  const flow = () => search()?.flow || '';
  const targetEmail = () => auth.user()?.email || searchEmail() || manualEmail().trim();

  let redirectTimer: ReturnType<typeof setTimeout> | undefined;
  let countdownInterval: ReturnType<typeof setInterval> | undefined;

  onCleanup(() => {
    clearTimeout(redirectTimer);
    clearInterval(countdownInterval);
  });

  const startCountdown = (seconds: number) => {
    clearInterval(countdownInterval);
    const until = Date.now() + seconds * 1000;
    sessionStorage.setItem(COOLDOWN_STORAGE_KEY, String(until));
    setCountdown(seconds);

    countdownInterval = setInterval(() => {
      setCountdown((prev) => {
        const next = prev - 1;
        if (next <= 0) {
          clearInterval(countdownInterval);
          sessionStorage.removeItem(COOLDOWN_STORAGE_KEY);
          return 0;
        }
        return next;
      });
    }, 1000);
  };

  const redirectAfterSuccess = async () => {
    invalidateOrgCache();

    // 1. Better Auth autoSignInAfterVerification sets the session cookie.
    //    Activate single org proactively and prime org cache for instant routing.
    try {
      const orgs = await fetchUserOrganizations(true);
      if (orgs.length === 1) {
        await authClient.organization.setActive({ organizationId: orgs[0].id });
      }
    } catch {
      /* Org already active or unavailable */
    }

    // 2. Hydrate session in auth store
    const sessionRestored = await actions.initSession().catch(() => false);
    sessionStorage.removeItem(COOLDOWN_STORAGE_KEY);

    redirectTimer = setTimeout(async () => {
      const currentUser = auth.user();
      if (sessionRestored && currentUser) {
        const isGlobal = isGlobalPortalHost(window.location.hostname);
        const currentSlug = resolveSlugFromHost(window.location.hostname);
        const decision = await resolvePostAuthRouting(currentUser, isGlobal, currentSlug, '/dashboard');
        const navigated = await executeAuthNavigation(decision, {
          safePath: '/dashboard',
          switchOrg: actions.switchOrganization,
        });
        if (!navigated) {
          navigate({ to: '/login', search: { redirect: undefined }, replace: true });
        }
      } else {
        navigate({
          to: '/login',
          search: { redirect: undefined, email: targetEmail() || undefined },
          replace: true,
        });
      }
    }, 1100);
  };

  onMount(async () => {
    const currentToken = token();
    if (currentToken) {
      setStatus('verifying');
      try {
        const res = await authClient.verifyEmail({ query: { token: currentToken } });
        if (res.error) {
          throw new Error(getFriendlyErrorMessage(res.error, 'El enlace de verificación es inválido o expiró.'));
        }

        // Step 1 of 2-step email change: Better Auth just emailed the NEW address
        if (flow() === 'change-email-confirm') {
          setStatus('change_email_step1');
          toast.success('Solicitud aprobada. Revisa tu nuevo correo electrónico para confirmar el cambio.');
          return;
        }

        broadcast.emit(BroadcastEvents.EMAIL_VERIFIED, { verified: true }, { remoteOnly: true });
        broadcast.emit(BroadcastEvents.AUTH_LOGIN, { verified: true }, { remoteOnly: true });

        setStatus('verified');
        toast.success('¡Correo electrónico verificado con éxito!');
        await redirectAfterSuccess();
      } catch (err: unknown) {
        const friendly = getFriendlyErrorMessage(err, 'El enlace de verificación es inválido o ha expirado.');
        setErrorMessage(friendly);
        toast.error(friendly);
        setStatus('error');
      }
      return;
    }

    // Cross-device SSE verification listener
    const handleSseVerified = () => {
      if (status() === 'waiting' || status() === 'error') {
        setStatus('verified');
        toast.success('¡Correo electrónico verificado con éxito!');
        void redirectAfterSuccess();
      }
    };
    window.addEventListener(RealtimeEvents.USER.EMAIL_VERIFIED, handleSseVerified);

    // Cross-tab BroadcastChannel verification listeners
    const unbindEmailVerified = broadcast.on(BroadcastEvents.EMAIL_VERIFIED, () => {
      if (status() === 'waiting' || status() === 'error') {
        setStatus('verified');
        toast.success('¡Correo verificado en otra pestaña!');
        void redirectAfterSuccess();
      }
    });

    const unbindAuthLogin = broadcast.on(BroadcastEvents.AUTH_LOGIN, () => {
      if (status() === 'waiting' || status() === 'error') {
        setStatus('verified');
        void redirectAfterSuccess();
      }
    });

    // Tab visibility recovery: if verified in another tab/device, detect session on focus
    const handleVisibilityChange = async () => {
      if (
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        (status() === 'waiting' || status() === 'error')
      ) {
        const hasSession = await actions.initSession().catch(() => false);
        const u = auth.user();
        if (hasSession && u?.emailVerified === true) {
          setStatus('verified');
          toast.success('¡Cuenta verificada exitosamente!');
          void redirectAfterSuccess();
        }
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    onCleanup(() => {
      window.removeEventListener(RealtimeEvents.USER.EMAIL_VERIFIED, handleSseVerified);
      unbindEmailVerified();
      unbindAuthLogin();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    });

    // Restore active resend cooldown ONLY if a recent send actually occurred
    const until = sessionStorage.getItem(COOLDOWN_STORAGE_KEY);
    if (until) {
      const remaining = Math.ceil((parseInt(until, 10) - Date.now()) / 1000);
      if (remaining > 0) {
        startCountdown(remaining);
        return;
      }
      sessionStorage.removeItem(COOLDOWN_STORAGE_KEY);
    }

    // Auto-send ONLY when an authenticated unverified user lands here with no active cooldown
    const user = auth.user();
    if (user?.email && !user.emailVerified) {
      try {
        await authClient.sendVerificationEmail({
          email: user.email,
          callbackURL: '/verify-email',
        });
        toast.info(`Hemos enviado un enlace de verificación a ${user.email}`);
        startCountdown(60);
      } catch (err) {
        console.warn('[VerifyEmail] Error al auto-enviar verificación:', err);
      }
    }
  });

  createEffect(() => {
    const user = auth.user();
    const s = status();
    if ((s === 'waiting' || s === 'error') && user?.emailVerified === true) {
      setStatus('verified');
      toast.success('¡Cuenta verificada exitosamente!');
      void redirectAfterSuccess();
    }
  });

  const handleResend = async () => {
    if (resending() || countdown() > 0) return;
    const emailToSend = targetEmail();
    if (!emailToSend || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailToSend)) {
      toast.error('Ingresa un correo electrónico válido para reenviar el enlace');
      return;
    }

    setResending(true);
    try {
      const res = await authClient.sendVerificationEmail({
        email: emailToSend,
        callbackURL: '/verify-email',
      });
      if (res.error) throw new Error(getFriendlyErrorMessage(res.error, 'Error al reenviar el correo'));

      toast.success(`Hemos enviado un nuevo enlace de verificación a ${emailToSend}.`);
      setErrorMessage('');
      setStatus('waiting');
      startCountdown(60);
    } catch (err: unknown) {
      toast.error(getFriendlyErrorMessage(err, 'Error al reenviar el correo'));
    } finally {
      setResending(false);
    }
  };

  const handleManualRecheck = async () => {
    if (checkingStatus()) return;
    setCheckingStatus(true);
    try {
      const hasSession = await actions.initSession().catch(() => false);
      const u = auth.user();
      if (hasSession && u?.emailVerified === true) {
        setStatus('verified');
        toast.success('¡Cuenta verificada! Entrando a tu espacio de trabajo...');
        await redirectAfterSuccess();
      } else {
        toast.info('Aún no detectamos tu confirmación. Abre el enlace desde tu correo o inicia sesión si ya verificaste en otro dispositivo.');
      }
    } finally {
      setCheckingStatus(false);
    }
  };

  const handleLogoutOrLogin = () => {
    sessionStorage.removeItem(COOLDOWN_STORAGE_KEY);
    if (auth.isAuthenticated()) {
      void actions.logout(true).then(() =>
        navigate({ to: '/login', search: { redirect: undefined }, replace: true }),
      );
    } else {
      navigate({
        to: '/login',
        search: { redirect: undefined, email: targetEmail() || undefined },
        replace: true,
      });
    }
  };

  return (
    <div
      class="w-full p-6 sm:p-8 rounded-2xl text-center transition-all duration-300"
      classList={{
        'bg-card/85 backdrop-blur-md shadow-2xl ring-1 ring-white/10': !!branding.tenant()?.loginBgUrl,
        'bg-card border border-border shadow-card': !branding.tenant()?.loginBgUrl,
      }}
    >
      <Switch>
        {/* ── VERIFIED ─────────────────────────────────────────── */}
        <Match when={status() === 'verified'}>
          <div class="flex flex-col items-center py-6" role="status">
            <div class="size-16 bg-success/10 text-success rounded-full flex items-center justify-center mb-4">
              <CheckIcon class="size-8" />
            </div>
            <h2 class="text-2xl font-bold text-heading">¡Cuenta verificada!</h2>
            <p class="text-muted mt-2 text-sm max-w-sm">
              Tu correo electrónico ha sido confirmado correctamente. Preparando tu espacio de trabajo…
            </p>
          </div>
        </Match>

        {/* ── CHANGE EMAIL STEP 1 APPROVED ─────────────────────── */}
        <Match when={status() === 'change_email_step1'}>
          <div class="flex flex-col items-center py-4 space-y-4" role="status">
            <div class="size-16 bg-primary/10 text-primary rounded-full flex items-center justify-center">
              <MailIcon class="size-8" />
            </div>
            <div>
              <h2 class="text-2xl font-bold text-heading">Paso 1 de 2 aprobado</h2>
              <p class="text-muted mt-2 text-sm leading-relaxed max-w-sm mx-auto">
                Autorizaste el cambio desde tu correo anterior. Hemos enviado un enlace de confirmación final a tu <strong>nueva dirección de correo</strong> para completar la actualización.
              </p>
            </div>
            <div class="w-full pt-2 flex flex-col gap-2.5">
              <Button
                fullWidth
                onClick={() => navigate({ to: auth.isAuthenticated() ? '/profile' : '/login', replace: true })}
              >
                {auth.isAuthenticated() ? 'Volver a mi perfil' : 'Ir al inicio de sesión'}
              </Button>
            </div>
          </div>
        </Match>

        {/* ── VERIFYING (spinner) ──────────────────────────────── */}
        <Match when={status() === 'verifying'}>
          <div class="flex flex-col items-center py-6" role="status" aria-label="Verificando cuenta">
            <div class="size-14 border-4 border-primary border-t-transparent rounded-full animate-spin mb-4" />
            <h2 class="text-2xl font-bold text-heading">Verificando enlace…</h2>
            <p class="text-muted mt-2 text-sm">
              Estamos validando tu confirmación de correo electrónico.
            </p>
          </div>
        </Match>

        {/* ── ERROR (expired / invalid token) ──────────────────── */}
        <Match when={status() === 'error'}>
          <div class="flex flex-col items-center">
            <div class="size-16 bg-danger/10 text-danger rounded-full flex items-center justify-center mb-5 text-2xl font-bold">
              !
            </div>
            <h2 class="text-2xl font-bold text-heading">Enlace inválido o expirado</h2>
            <p class="text-muted mt-2.5 text-sm leading-relaxed">
              {errorMessage() || 'Este enlace de verificación ya fue utilizado o ha expirado. Solicita un nuevo enlace para continuar.'}
            </p>

            <div class="flex flex-col gap-3 w-full mt-6 text-left">
              <Show
                when={!auth.user()?.email}
              >
                <div class="space-y-1.5">
                  <label for="verify-error-email" class="text-xs font-medium text-heading">
                    Correo electrónico registrado
                  </label>
                  <input
                    id="verify-error-email"
                    type="email"
                    placeholder="nombre@empresa.com"
                    value={manualEmail() || searchEmail()}
                    onInput={(e) => setManualEmail(e.currentTarget.value)}
                    class="w-full px-3.5 py-2.5 text-sm rounded-xl border border-border bg-surface text-heading placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                  />
                </div>
              </Show>

              <Button
                fullWidth
                onClick={handleResend}
                loading={resending()}
                loadingText="Enviando enlace…"
                disabled={resending() || countdown() > 0 || !targetEmail()}
                icon={<MailIcon class="size-4" />}
              >
                {countdown() > 0
                  ? `Reenviar en ${countdown()}s`
                  : 'Solicitar nuevo enlace de verificación'}
              </Button>

              <Button
                variant="outline"
                size="sm"
                fullWidth
                onClick={handleLogoutOrLogin}
                icon={<LogoutIcon class="size-4" />}
              >
                {auth.isAuthenticated() ? 'Cerrar sesión' : 'Volver al inicio de sesión'}
              </Button>
            </div>
          </div>
        </Match>

        {/* ── WAITING (check inbox + resend + manual recheck) ──── */}
        <Match when={status() === 'waiting'}>
          <div class="flex flex-col items-center">
            <div class="size-16 bg-primary/10 text-primary rounded-full flex items-center justify-center mb-5">
              <MailIcon class="size-8" />
            </div>
            <h2 class="text-2xl font-bold text-heading">Revisa tu bandeja de entrada</h2>

            <p class="text-muted mt-3 text-sm leading-relaxed">
              <Show
                when={targetEmail()}
                fallback="Hemos enviado un enlace de verificación a tu correo registrado. Ábrelo para activar tu cuenta."
              >
                Hemos enviado un enlace de verificación a{' '}
                <strong class="text-heading font-semibold break-all">{targetEmail()}</strong>.
                Abre el correo y haz clic en el botón para ingresar automáticamente.
              </Show>
            </p>

            <Show when={tenantSlugHint()}>
              <div class="mt-3">
                <Badge variant="primary" class="font-mono text-[11px] px-2.5 py-0.5">
                  {tenantSlugHint()}.zelys.app
                </Badge>
              </div>
            </Show>

            <p class="text-xs text-muted/80 mt-3">
              ¿No lo ves? Revisa tu carpeta de correo no deseado (spam) o promociones.
            </p>

            <div class="flex flex-col gap-2.5 w-full mt-7">
              <Show when={!auth.user()?.email && !searchEmail()}>
                <input
                  type="email"
                  placeholder="Ingresa tu correo electrónico"
                  value={manualEmail()}
                  onInput={(e) => setManualEmail(e.currentTarget.value)}
                  class="w-full px-3.5 py-2.5 text-sm rounded-xl border border-border bg-surface text-heading placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary"
                />
              </Show>

              <Button
                fullWidth
                onClick={handleManualRecheck}
                loading={checkingStatus()}
                loadingText="Comprobando…"
                icon={<CheckIcon class="size-4" />}
              >
                Ya confirmé mi correo
              </Button>

              <Button
                variant="outline"
                fullWidth
                onClick={handleResend}
                loading={resending()}
                loadingText="Reenviando…"
                disabled={resending() || countdown() > 0 || !targetEmail()}
                icon={<MailIcon class="size-4" />}
              >
                {countdown() > 0
                  ? `Reenviar correo en ${countdown()}s`
                  : 'Reenviar correo de verificación'}
              </Button>

              <Button
                variant="ghost"
                size="sm"
                fullWidth
                onClick={handleLogoutOrLogin}
                icon={<LogoutIcon class="size-4" />}
              >
                {auth.isAuthenticated() ? 'Cerrar sesión' : 'Volver al inicio de sesión'}
              </Button>
            </div>
          </div>
        </Match>
      </Switch>
    </div>
  );
};

export default VerifyEmail;
