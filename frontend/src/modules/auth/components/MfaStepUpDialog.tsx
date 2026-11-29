import { Component, Show, createSignal, createEffect } from 'solid-js';
import { Portal } from 'solid-js/web';
import { toast } from 'solid-sonner';
import { profileApi } from '@modules/profile/data/profile.api';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import Button from '@form/Button';
import { LockIcon } from '@icons/LockIcon';

export interface MfaStepUpDialogProps {
  open: boolean;
  title?: string;
  description?: string;
  onClose: () => void;
  onVerified: () => void | Promise<void>;
}

/**
 * Reusable MFA step-up verification modal triggered when a high-risk action
 * returns 403 MFA_STEP_UP_REQUIRED (e.g. creating a company, changing email, company settings).
 */
export const MfaStepUpDialog: Component<MfaStepUpDialogProps> = (props) => {
  const [code, setCode] = createSignal('');
  const [submitting, setSubmitting] = createSignal(false);
  let inputRef: HTMLInputElement | undefined;

  createEffect(() => {
    if (props.open) {
      setCode('');
      setSubmitting(false);
      queueMicrotask(() => inputRef?.focus());
    }
  });

  const handleSubmit = async (e?: Event) => {
    e?.preventDefault();
    const clean = code().replace(/\D/g, '').trim();
    if (clean.length !== 6) {
      toast.error('Ingresa el código de 6 dígitos de tu aplicación de autenticación');
      return;
    }

    setSubmitting(true);
    try {
      await profileApi.verifyMfa(clean);
      toast.success('Identidad confirmada');
      await props.onVerified();
      props.onClose();
    } catch (err) {
      toast.error(getFriendlyErrorMessage(err, 'Código de verificación inválido'));
      setCode('');
      queueMicrotask(() => inputRef?.focus());
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Show when={props.open}>
      <Portal>
        <div
          class="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-xs p-4 animate-in fade-in duration-150"
          role="dialog"
          aria-modal="true"
          aria-labelledby="mfa-step-up-title"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && !submitting()) props.onClose();
          }}
        >
          <div class="w-full max-w-sm rounded-2xl bg-card border border-border shadow-2xl p-6 space-y-4">
            <div class="flex items-start gap-3">
              <div class="size-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
                <LockIcon class="size-5" />
              </div>
              <div class="min-w-0">
                <h3 id="mfa-step-up-title" class="text-base font-bold text-heading">
                  {props.title ?? 'Confirmación de seguridad (2FA)'}
                </h3>
                <p class="text-xs text-muted mt-0.5 leading-relaxed">
                  {props.description ?? 'Ingresa el código de 6 dígitos de tu app de autenticación para autorizar esta operación.'}
                </p>
              </div>
            </div>

            <form onSubmit={handleSubmit} class="space-y-4" novalidate>
              <div>
                <label for="mfa-step-up-code" class="block text-xs font-medium text-heading mb-1.5">
                  Código de 6 dígitos *
                </label>
                <input
                  ref={inputRef}
                  id="mfa-step-up-code"
                  type="text"
                  inputMode="numeric"
                  autocomplete="one-time-code"
                  maxLength={6}
                  placeholder="000000"
                  value={code()}
                  disabled={submitting()}
                  onInput={(e) => {
                    const digits = e.currentTarget.value.replace(/\D/g, '').slice(0, 6);
                    e.currentTarget.value = digits;
                    setCode(digits);
                    if (digits.length === 6 && !submitting()) {
                      void handleSubmit();
                    }
                  }}
                  class="w-full px-3.5 py-2.5 text-center text-lg tracking-[0.35em] font-mono rounded-xl border border-border bg-surface text-heading placeholder:text-muted focus:outline-none focus:ring-2 focus:ring-primary/30 focus:border-primary disabled:opacity-60"
                />
              </div>

              <div class="flex items-center justify-end gap-2 pt-1">
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={submitting()}
                  onClick={() => props.onClose()}
                >
                  Cancelar
                </Button>
                <Button
                  type="submit"
                  size="sm"
                  loading={submitting()}
                  loadingText="Verificando…"
                  disabled={submitting() || code().length !== 6}
                >
                  Confirmar
                </Button>
              </div>
            </form>
          </div>
        </div>
      </Portal>
    </Show>
  );
};

export default MfaStepUpDialog;
