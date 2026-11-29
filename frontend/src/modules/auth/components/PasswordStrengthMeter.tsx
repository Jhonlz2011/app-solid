import { Component, Show, For } from 'solid-js';

export interface PasswordStrengthMeterProps {
  password: string;
  showHints?: boolean;
}

/**
 * Shared password strength indicator used across Register, AcceptInvitation, and ResetPassword.
 */
export const PasswordStrengthMeter: Component<PasswordStrengthMeterProps> = (props) => {
  const checks = () => {
    const p = props.password || '';
    return {
      minLength: p.length >= 8,
      hasUpper: /[A-Z]/.test(p),
      hasNumber: /[0-9]/.test(p),
      hasSymbol: /[^A-Za-z0-9]/.test(p),
    };
  };

  const strength = () => {
    const p = props.password || '';
    if (!p) return 0;
    const c = checks();
    return Number(c.minLength) + Number(c.hasUpper) + Number(c.hasNumber) + Number(c.hasSymbol);
  };

  const label = () => ['', 'Débil', 'Regular', 'Buena', 'Fuerte'][strength()];
  const color = () => ['bg-border', 'bg-danger', 'bg-warning', 'bg-primary', 'bg-success'][strength()];
  const labelColor = () => ['text-muted', 'text-danger', 'text-warning', 'text-primary', 'text-success'][strength()];

  return (
    <Show when={props.password}>
      <div class="mt-1.5 px-1 space-y-1.5">
        <div class="flex items-center gap-2">
          <div class="flex-1 flex gap-1" role="progressbar" aria-valuenow={strength()} aria-valuemin={0} aria-valuemax={4}>
            <For each={[0, 1, 2, 3]}>
              {(i) => (
                <div class={`h-1 flex-1 rounded-full transition-colors duration-300 ${i < strength() ? color() : 'bg-border'}`} />
              )}
            </For>
          </div>
          <span class={`text-[11px] font-semibold ${labelColor()}`}>{label()}</span>
        </div>

        <Show when={props.showHints !== false}>
          <div class="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
            <span class={checks().minLength ? 'text-success font-medium' : 'text-muted'}>
              {checks().minLength ? '✓' : '·'} 8+ caracteres
            </span>
            <span class={checks().hasUpper ? 'text-success font-medium' : 'text-muted'}>
              {checks().hasUpper ? '✓' : '·'} Mayúscula
            </span>
            <span class={checks().hasNumber ? 'text-success font-medium' : 'text-muted'}>
              {checks().hasNumber ? '✓' : '·'} Número
            </span>
            <span class={checks().hasSymbol ? 'text-success font-medium' : 'text-muted'}>
              {checks().hasSymbol ? '✓' : '·'} Símbolo
            </span>
          </div>
        </Show>
      </div>
    </Show>
  );
};

export default PasswordStrengthMeter;
