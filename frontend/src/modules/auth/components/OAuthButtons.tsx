import { Component, createSignal, onMount, onCleanup } from 'solid-js';
import { toast } from 'solid-sonner';
import { authClient } from '@shared/lib/auth-client';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import { getSafeRedirectPath } from '../utils/resolve-routing';
import Button from '@form/Button';

interface OAuthButtonsProps {
  redirectPath?: string;
  class?: string;
  mode?: 'login' | 'register';
  /** When true in login mode (global portal in.zelys.app only), allows automatic sign-up redirecting new users to /register. */
  allowSignUp?: boolean;
}

export const GoogleIcon: Component<{ class?: string }> = (props) => (
  <svg class={props.class || "size-4.5"} viewBox="0 0 24 24">
    <path
      fill="#4285F4"
      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
    />
    <path
      fill="#34A853"
      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
    />
    <path
      fill="#FBBC05"
      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
    />
    <path
      fill="#EA4335"
      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
    />
  </svg>
);

export const MicrosoftIcon: Component<{ class?: string }> = (props) => (
  <svg class={props.class || "size-4.5"} viewBox="0 0 23 23">
    <path fill="#f35325" d="M1 1h10v10H1z" />
    <path fill="#81bc06" d="M12 1h10v10H12z" />
    <path fill="#05a6f0" d="M1 12h10v10H1z" />
    <path fill="#ffba08" d="M12 12h10v10H12z" />
  </svg>
);

export const OAuthButtons: Component<OAuthButtonsProps> = (props) => {
  const [loadingProvider, setLoadingProvider] = createSignal<'google' | 'microsoft' | null>(null);
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  // Industry Standard: Reset loading state on mount, Back/Forward browser navigation (BFCache), or tab visibility
  onMount(() => {
    const handleReset = () => setLoadingProvider(null);

    // 1. Reset immediately on component mount
    handleReset();

    // 2. Reset on pageshow (handles BFCache restore when user presses Back button from Google/Microsoft)
    window.addEventListener('pageshow', handleReset);

    // 3. Reset on visibilitychange (handles user returning to the tab)
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        handleReset();
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);

    onCleanup(() => {
      clearTimeout(timeoutId);
      window.removeEventListener('pageshow', handleReset);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    });
  });

  const handleOAuthSignIn = async (provider: 'google' | 'microsoft') => {
    if (loadingProvider()) return;

    setLoadingProvider(provider);
    clearTimeout(timeoutId);
    timeoutId = setTimeout(() => {
      setLoadingProvider(null);
    }, 15000);
    try {
      const callbackOrigin = window.location.origin;
      let targetPath = '/login';

      if (props.mode === 'register') {
        targetPath = props.redirectPath && props.redirectPath.startsWith('/register')
          ? props.redirectPath
          : '/register';
      } else if (props.redirectPath) {
        const safeRedirect = getSafeRedirectPath(props.redirectPath);
        if (safeRedirect !== '/dashboard') {
          targetPath = `/login?redirect=${encodeURIComponent(safeRedirect)}`;
        }
      }

      const targetWithParam = targetPath.includes('?')
        ? `${targetPath}&session=true`
        : `${targetPath}?session=true`;

      const callbackURL = `${callbackOrigin}${targetWithParam}`;
      // O-02: errorCallbackURL is context-aware (returns to current page, not hardcoded /login)
      const currentPath = window.location.pathname;
      const errorCallbackURL = `${callbackOrigin}${currentPath === '/' ? '/login' : currentPath}`;
      const canRequestSignUp = props.mode === 'register' || Boolean(props.allowSignUp);
      const newUserCallbackURL = canRequestSignUp && props.mode !== 'register'
        ? `${callbackOrigin}/register?session=true`
        : undefined;

      const res = await authClient.signIn.social({
        provider,
        callbackURL,
        ...(newUserCallbackURL ? { newUserCallbackURL } : {}),
        errorCallbackURL,
        // Smart sign-up is ONLY enabled on /register or explicitly on the global portal (in.zelys.app).
        // Tenant subdomains keep requestSignUp=false (also enforced server-side in better-auth.ts).
        requestSignUp: canRequestSignUp,
      });

      if (res?.error) {
        throw new Error(getFriendlyErrorMessage(res.error, `Error al iniciar sesión con ${provider}`));
      }
    } catch (err) {
      clearTimeout(timeoutId);
      setLoadingProvider(null);
      toast.error(getFriendlyErrorMessage(err, `No se pudo conectar con ${provider === 'google' ? 'Google' : 'Microsoft'}`));
    }
  };

  return (
    <div class={`flex flex-col sm:flex-row gap-2.5 w-full ${props.class || ''}`}>
      {/* Botón Google */}
      <Button
        variant="outline"
        size="md"
        radius="xl"
        fullWidth
        class="bg-card-alt/50 hover:bg-card-alt border-border/80 hover:border-border-strong font-medium"
        disabled={loadingProvider() !== null}
        loading={loadingProvider() === 'google'}
        loadingText="Conectando…"
        icon={<GoogleIcon class="size-4.5 shrink-0" />}
        onClick={() => handleOAuthSignIn('google')}
      >
        <span class="truncate">
          {props.mode === 'register' ? 'Google' : 'Continuar con Google'}
        </span>
      </Button>

      {/* Botón Microsoft Entra ID */}
      <Button
        variant="outline"
        size="md"
        radius="xl"
        fullWidth
        class="bg-card-alt/50 hover:bg-card-alt border-border/80 hover:border-border-strong font-medium"
        disabled={loadingProvider() !== null}
        loading={loadingProvider() === 'microsoft'}
        loadingText="Conectando…"
        icon={<MicrosoftIcon class="size-4.5 shrink-0" />}
        onClick={() => handleOAuthSignIn('microsoft')}
      >
        <span class="truncate">
          {props.mode === 'register' ? 'Microsoft' : 'Continuar con Microsoft'}
        </span>
      </Button>
    </div>
  );
};

export default OAuthButtons;
