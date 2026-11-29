import { Component, createSignal, Show } from 'solid-js';
import { useNavigate, useSearch } from '@tanstack/solid-router';
import { createForm } from '@tanstack/solid-form';
import { toast } from 'solid-sonner';
import { ResetPasswordSchema, type ResetPasswordFormData } from '@app/schema/frontend';
import { authClient } from '@shared/lib/auth-client';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import TextField from '@form/TextField';
import Button from '@form/Button';
import { FormSubmissionContext } from '@shared/ui/form/form.types';
import PasswordStrengthMeter from '../components/PasswordStrengthMeter';
import { LockIcon } from '@icons/LockIcon';

const ResetPassword: Component = () => {
  const navigate = useNavigate();
  const search = useSearch({ from: '/auth-layout/reset-password' });

  const searchParams = () => (typeof search === 'function' ? search() : search);
  const token = () => searchParams()?.token || '';

  const [hasAttemptedSubmit, setHasAttemptedSubmit] = createSignal(false);

  const form = createForm(() => ({
    defaultValues: {
      password: '',
      confirmPassword: '',
    } as ResetPasswordFormData,
    validators: {
      onChange: ResetPasswordSchema,
      onSubmit: ({ value }) => {
        if (!value.password || value.password.length < 8) {
          return 'La contraseña debe tener al menos 8 caracteres';
        }
        if (value.password !== value.confirmPassword) {
          return 'Las contraseñas no coinciden';
        }
        return undefined;
      },
    },
    onSubmit: async ({ value }) => {
      const currentToken = token();
      if (!currentToken) {
        toast.error('El enlace de recuperación es inválido o incompleto');
        return;
      }

      try {
        const res = await authClient.resetPassword({
          newPassword: value.password,
          token: currentToken,
        });

        if (res.error) {
          throw new Error(getFriendlyErrorMessage(res.error, 'El enlace expiró o es inválido'));
        }

        toast.success('¡Contraseña actualizada correctamente! Inicia sesión con tu nueva contraseña.');
        navigate({ to: '/login', replace: true });
      } catch (err) {
        toast.error(getFriendlyErrorMessage(err, 'No se pudo restablecer la contraseña'));
      }
    },
  }));

  return (
    <div class="w-full p-6 sm:p-8 bg-card border border-border rounded-2xl shadow-card">
      <div class="mb-6">
        <h1 class="text-xl sm:text-2xl font-bold text-heading tracking-tight">Restablecer contraseña</h1>
        <p class="text-xs sm:text-sm text-muted mt-1">
          Elige una nueva contraseña segura. Todas tus sesiones anteriores se cerrarán automáticamente.
        </p>
      </div>

      <Show
        when={Boolean(token())}
        fallback={
          <div class="text-center py-6 space-y-4">
            <div class="size-12 rounded-full bg-danger/10 text-danger flex items-center justify-center mx-auto text-xl font-bold">
              ✕
            </div>
            <p class="text-sm text-muted">
              El enlace de recuperación no es válido o ha expirado. Solicita uno nuevo.
            </p>
            <Button variant="outline" fullWidth onClick={() => navigate({ to: '/forgot-password' })}>
              Solicitar nuevo enlace
            </Button>
          </div>
        }
      >
        <FormSubmissionContext.Provider value={hasAttemptedSubmit}>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setHasAttemptedSubmit(true);
              form.handleSubmit();
            }}
            class="flex flex-col gap-4"
            novalidate
          >
            <form.Field name="password">
              {(f) => (
                <div class="flex flex-col gap-1">
                  <TextField.Root field={f}>
                    <TextField.Label>Nueva contraseña *</TextField.Label>
                    <TextField.PasswordInput
                      id="reset-password"
                      placeholder="Mínimo 8 caracteres"
                      autocomplete="new-password"
                      leftIcon={<LockIcon class="size-4 text-muted" />}
                    />
                    <TextField.ErrorMessage />
                  </TextField.Root>
                  <PasswordStrengthMeter password={f().state.value} />
                </div>
              )}
            </form.Field>

            <form.Field
              name="confirmPassword"
              validators={{
                onChangeListenTo: ['password'],
                onChange: ({ value, fieldApi }) => {
                  const pwd = fieldApi.form.getFieldValue('password');
                  if (value && value !== pwd) return 'Las contraseñas no coinciden';
                  return undefined;
                },
              }}
            >
              {(f) => (
                <TextField.Root field={f}>
                  <TextField.Label>Confirmar contraseña *</TextField.Label>
                  <TextField.PasswordInput
                    id="reset-confirm-password"
                    placeholder="Repite tu nueva contraseña"
                    autocomplete="new-password"
                    leftIcon={<LockIcon class="size-4 text-muted" />}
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
                  fullWidth
                  disabled={s().isSubmitting}
                  loading={s().isSubmitting}
                  loadingText="Actualizando contraseña…"
                  class="mt-2"
                >
                  Guardar nueva contraseña
                </Button>
              )}
            />
          </form>
        </FormSubmissionContext.Provider>
      </Show>
    </div>
  );
};

export default ResetPassword;
