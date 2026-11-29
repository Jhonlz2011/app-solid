import { Component, createSignal, Show, onCleanup } from 'solid-js';
import { useNavigate } from '@tanstack/solid-router';
import { createForm } from '@tanstack/solid-form';
import { toast } from 'solid-sonner';
import { ForgotPasswordSchema, type ForgotPasswordFormData } from '@app/schema/frontend';
import { authClient } from '@shared/lib/auth-client';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import TextField from '@form/TextField';
import Button from '@form/Button';
import AuthCard from '../components/AuthCard';
import { FormSubmissionContext } from '@shared/ui/form/form.types';
import Turnstile, { type TurnstileHandle } from '@shared/ui/Turnstile';
import { MailIcon } from '@icons/MailIcon';
import { CheckIcon } from '@icons/CheckIcon';

const ForgotPassword: Component = () => {
  const navigate = useNavigate();

  const [hasAttemptedSubmit, setHasAttemptedSubmit] = createSignal(false);
  const [submittedEmail, setSubmittedEmail] = createSignal<string | null>(null);
  const [resending, setResending] = createSignal(false);
  const [cooldown, setCooldown] = createSignal(0);

  let turnstileRef: TurnstileHandle | undefined;
  let cooldownTimer: ReturnType<typeof setInterval> | undefined;

  onCleanup(() => clearInterval(cooldownTimer));

  const startCooldown = (seconds = 60) => {
    clearInterval(cooldownTimer);
    setCooldown(seconds);
    cooldownTimer = setInterval(() => {
      setCooldown((prev) => {
        if (prev <= 1) {
          clearInterval(cooldownTimer);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
  };

  const sendResetLink = async (cleanEmail: string) => {
    const turnstileToken = await turnstileRef!.getToken();
    const res = await authClient.requestPasswordReset({
      email: cleanEmail,
      redirectTo: `${window.location.origin}/reset-password`,
      fetchOptions: { headers: { 'x-turnstile-token': turnstileToken } },
    });

    if (res.error) {
      throw new Error(getFriendlyErrorMessage(res.error, 'No se pudo procesar la solicitud'));
    }
  };

  const form = createForm(() => ({
    defaultValues: {
      email: '',
    } as ForgotPasswordFormData,
    validators: {
      onChange: ForgotPasswordSchema,
      onSubmit: ForgotPasswordSchema,
    },
    onSubmit: async ({ value }) => {
      const cleanEmail = value.email.trim().toLowerCase();
      try {
        await sendResetLink(cleanEmail);
        setSubmittedEmail(cleanEmail);
        startCooldown(60);
        toast.success('Si el correo está registrado, recibirás un enlace de recuperación.');
      } catch (err) {
        turnstileRef?.reset();
        toast.error(getFriendlyErrorMessage(err, 'No se pudo enviar el correo de recuperación'));
      }
    },
  }));

  const handleResend = async () => {
    const email = submittedEmail();
    if (!email || resending() || cooldown() > 0) return;
    setResending(true);
    try {
      await sendResetLink(email);
      startCooldown(60);
      toast.success('Hemos enviado un nuevo enlace de recuperación.');
    } catch (err) {
      turnstileRef?.reset();
      toast.error(getFriendlyErrorMessage(err, 'No se pudo reenviar el enlace'));
    } finally {
      setResending(false);
    }
  };

  return (
    <AuthCard>
      <Show
        when={!submittedEmail()}
        fallback={
          <div class="flex flex-col items-center text-center py-4 gap-4">
            <div class="size-14 rounded-full bg-success/10 text-success flex items-center justify-center">
              <CheckIcon class="size-7" />
            </div>
            <div>
              <h1 class="text-xl font-bold text-heading tracking-tight">Revisa tu correo</h1>
              <p class="text-sm text-muted mt-1.5 leading-relaxed">
                Si existe una cuenta asociada a <strong class="text-heading">{submittedEmail()}</strong>, te hemos enviado un enlace seguro para restablecer tu contraseña.
              </p>
              <p class="text-xs text-muted/80 mt-2">
                Revisa también tu carpeta de spam. El enlace expira en 1 hora.
              </p>
            </div>
            <div class="flex flex-col gap-2.5 w-full mt-2">
              <Button
                variant="outline"
                radius="xl"
                fullWidth
                loading={resending()}
                loadingText="Reenviando…"
                disabled={resending() || cooldown() > 0}
                icon={<MailIcon class="size-4" />}
                onClick={handleResend}
              >
                {cooldown() > 0 ? `Reenviar enlace en ${cooldown()}s` : 'Reenviar enlace'}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                radius="xl"
                fullWidth
                onClick={() => navigate({ to: '/login', search: { email: submittedEmail() || undefined } })}
              >
                Volver al inicio de sesión
              </Button>
            </div>
          </div>
        }
      >
        <div class="mb-6">
          <h1 class="text-xl sm:text-2xl font-bold text-heading tracking-tight">Recuperar contraseña</h1>
          <p class="text-xs sm:text-sm text-muted mt-1">
            Ingresa tu correo electrónico y te enviaremos un enlace de un solo uso para crear una nueva contraseña.
          </p>
        </div>

        <FormSubmissionContext.Provider value={hasAttemptedSubmit}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setHasAttemptedSubmit(true);
              form.handleSubmit();
            }}
            class="flex flex-col gap-y-6"
            novalidate
          >
            <form.Field name="email">
              {(field) => (
                <TextField.Root field={field}>
                  <TextField.Label>Correo electrónico *</TextField.Label>
                  <TextField.Input
                    id="forgot-email"
                    type="email"
                    required
                    autocomplete="email"
                    placeholder="nombre@empresa.com"
                    leftIcon={<MailIcon class="size-4 text-muted" />}
                  />
                  <TextField.ErrorMessage />
                </TextField.Root>
              )}
            </form.Field>

            <form.Subscribe
              selector={(s) => ({ isSubmitting: s.isSubmitting })}
              children={(s) => (
                <Button
                  type="submit"
                  radius="xl"
                  fullWidth
                  class="font-semibold"
                  disabled={s().isSubmitting}
                  loading={s().isSubmitting}
                  loadingText="Enviando enlace…"
                >
                  Enviar enlace de recuperación
                </Button>
              )}
            />

            <p class="text-xs sm:text-sm text-muted text-center">
              ¿Recordaste tu contraseña?{' '}
              <a
                href="/login"
                class="text-primary hover:underline font-medium"
                onClick={(e) => { e.preventDefault(); navigate({ to: '/login' }); }}
              >
                Volver a iniciar sesión
              </a>
            </p>
          </form>
        </FormSubmissionContext.Provider>
      </Show>

      {/* Keep Turnstile mounted across initial submit and resend */}
      <Turnstile
        action="forgot_password"
        ref={(handle) => { turnstileRef = handle; }}
      />
    </AuthCard>
  );
};

export default ForgotPassword;
