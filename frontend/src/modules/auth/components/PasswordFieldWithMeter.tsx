import { Show, untrack, type Accessor, type JSX } from 'solid-js';
import TextField from '@form/TextField';
import type { FieldLike } from '@form/form.types';
import PasswordStrengthMeter from './PasswordStrengthMeter';

export interface PasswordFieldWithMeterProps {
    field: Accessor<FieldLike<string>>;
    label?: string;
    id?: string;
    placeholder?: string;
    autocomplete?: string;
    leftIcon?: JSX.Element;
    showHints?: boolean;
    disabled?: boolean | Accessor<boolean>;
}

/**
 * Password field paired with PasswordStrengthMeter.
 * Reserves a stable 20px error lane (`pt-5` on the meter) when a password is typed
 * so the Zero-CLS `ErrorMessage` (`absolute top-full mt-1`) never overlaps the bar.
 */
export function PasswordFieldWithMeter(props: PasswordFieldWithMeterProps) {
    return untrack(() => (
        <div class="flex flex-col">
            <TextField.Root field={props.field} disabled={props.disabled}>
                <TextField.Label>{props.label ?? 'Contraseña *'}</TextField.Label>
                <TextField.PasswordInput
                    id={props.id}
                    placeholder={props.placeholder ?? 'Mínimo 8 caracteres'}
                    autocomplete={props.autocomplete ?? 'new-password'}
                    leftIcon={props.leftIcon}
                />
                <TextField.ErrorMessage />
            </TextField.Root>
            <Show when={Boolean(props.field().state.value)}>
                <div class="pt-5">
                    <PasswordStrengthMeter
                        password={props.field().state.value}
                        showHints={props.showHints}
                    />
                </div>
            </Show>
        </div>
    ));
}

export default PasswordFieldWithMeter;
