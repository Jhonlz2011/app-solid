import { Component, createSignal, Show, createMemo, createEffect, on, onCleanup } from 'solid-js';
import { createForm } from '@tanstack/solid-form';
import { UserCreateSchema, type UserCreateData } from '@app/schema/frontend';
import type { RoleType } from '@app/schema/dto';
import { TextField, FieldLabel } from '@form/TextField';
import {
    SegmentedControl,
    SegmentedControlIndicator,
    SegmentedControlItem,
    SegmentedControlItemInput,
    SegmentedControlItemLabel,
} from '@form/SegmentedControl';
import Checkbox from '@form/Checkbox';
import Button from '@form/Button';
import Tooltip from '@overlay/Tooltip';
import { EntitySelect } from '@shared/ui/selectors';
import { FormSubmissionContext, hasFieldError, getFieldError } from '@shared/ui/form/form.types';
import { handleFormApiErrors } from '@shared/utils/form.utils';
import { copyToClipboard } from '@shared/utils/clipboard';
import { toast } from 'solid-sonner';
import { SparklesIcon } from '@icons/SparklesIcon';
import { AlertTriangleIcon } from '@icons/AlertTriangleIcon';
import { MailIcon } from '@icons/MailIcon';
import { KeyIcon } from '@icons/KeyIcon';
import { CopyIcon } from '@icons/CopyIcon';
import { EyeIcon } from '@icons/EyeIcon';
import { EyeOffIcon } from '@icons/EyeOffIcon';
import { RotateCwIcon } from '@icons/RotateCwIcon';
import { InfoIcon } from '@icons/InfoIcon';
import { useCheckUserEmail } from '../data/users.queries';
import { UserRolePicker } from './shared/UserRolePicker';
import { Badge } from '@display/Badge';

export type UserOnboardingMode = 'invite' | 'direct';

export interface UserCreateFormState {
    mode: UserOnboardingMode;
    isExistingUser: boolean;
    isAlreadyMember: boolean;
    canSubmit: boolean;
}

export interface UserCreateFormProps {
    formId?: string;
    roles: RoleType[];
    rolesLoading?: boolean;
    initialEntity?: { id: string; businessName: string; taxId: string } | null;
    initialRoleName?: string;
    freeAccountantSeatAvailable?: boolean;
    onSubmit: (values: UserCreateData) => void | Promise<void>;
    isSubmitting?: boolean;
    onStateChange?: (state: UserCreateFormState) => void;
}

function generateTemporaryPassword(length = 12): string {
    const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
    const lower = 'abcdefghijkmnopqrstuvwxyz';
    const digits = '23456789';
    const symbols = '@#$%&*!';
    const all = upper + lower + digits + symbols;

    const bytes = new Uint32Array(length);
    crypto.getRandomValues(bytes);

    const chars: string[] = [
        upper[bytes[0] % upper.length],
        lower[bytes[1] % lower.length],
        digits[bytes[2] % digits.length],
        symbols[bytes[3] % symbols.length],
    ];
    for (let i = 4; i < length; i++) {
        chars.push(all[bytes[i] % all.length]);
    }
    const shuffleBytes = new Uint32Array(chars.length);
    crypto.getRandomValues(shuffleBytes);
    for (let i = chars.length - 1; i > 0; i--) {
        const j = shuffleBytes[i] % (i + 1);
        [chars[i], chars[j]] = [chars[j], chars[i]];
    }
    return chars.join('');
}

export const UserCreateForm: Component<UserCreateFormProps> = (props) => {
    const [hasAttemptedSubmit, setHasAttemptedSubmit] = createSignal(false);
    const [onboardingMode, setOnboardingMode] = createSignal<UserOnboardingMode>('invite');
    const [showPassword, setShowPassword] = createSignal(true);

    const form = createForm(() => ({
        defaultValues: {
            username: undefined as string | undefined,
            email: '',
            roleIds: [] as number[],
            entityId: null as string | null,
            mode: 'invite' as UserOnboardingMode,
            temporaryPassword: '',
            mustChangePassword: true,
            sendEmail: true,
        } as UserCreateData,
        validators: {
            onChange: UserCreateSchema,
            onSubmit: UserCreateSchema,
        },
        onSubmit: async ({ value }) => {
            try {
                const effectiveMode: UserOnboardingMode = isExistingUser() ? 'invite' : onboardingMode();
                const payload: UserCreateData = {
                    ...value,
                    mode: effectiveMode,
                    username: isExistingUser() ? undefined : (value.username?.trim() || undefined),
                    temporaryPassword: effectiveMode === 'direct' ? value.temporaryPassword : undefined,
                    mustChangePassword: effectiveMode === 'direct' ? (value.mustChangePassword ?? true) : undefined,
                    sendEmail: value.sendEmail ?? (effectiveMode === 'invite'),
                };
                await props.onSubmit(payload);
            } catch (err) {
                handleFormApiErrors(form, err, 'Error al crear el usuario', props.formId ?? 'user-create-form');
            }
        },
    }));

    const emailValue = form.useStore((s) => s.values.email);
    const tempPasswordValue = form.useStore((s) => s.values.temporaryPassword ?? '');
    const formMeta = form.useStore((s) => ({
        canSubmit: s.canSubmit,
        isValidating: s.isValidating,
    }));

    const [checkedEmail, setCheckedEmail] = createSignal('');
    let emailDebounceTimer: ReturnType<typeof setTimeout> | undefined;

    createEffect(on(emailValue, (val) => {
        if (emailDebounceTimer) clearTimeout(emailDebounceTimer);
        const normalized = val?.trim().toLowerCase() ?? '';
        if (!normalized) {
            setCheckedEmail('');
            return;
        }
        emailDebounceTimer = setTimeout(() => {
            setCheckedEmail(normalized);
        }, 350);
    }));

    onCleanup(() => {
        if (emailDebounceTimer) clearTimeout(emailDebounceTimer);
    });

    const flushEmailCheck = () => {
        if (emailDebounceTimer) clearTimeout(emailDebounceTimer);
        setCheckedEmail(emailValue()?.trim().toLowerCase() ?? '');
    };

    const checkQuery = useCheckUserEmail(checkedEmail);

    const isAlreadyMember = createMemo(() => Boolean(checkQuery.data?.isAlreadyMember));
    const alreadyMemberStatus = createMemo(() => checkQuery.data?.membershipStatus);
    const isExistingUser = createMemo(() => Boolean(checkQuery.data?.exists && !checkQuery.data?.isAlreadyMember));

    const handleModeSwitch = (nextMode: UserOnboardingMode) => {
        if (nextMode === 'direct' && isExistingUser()) return;
        setOnboardingMode(nextMode);
        form.setFieldValue('mode', nextMode);
        if (nextMode === 'direct') {
            form.setFieldValue('sendEmail', false);
            form.setFieldValue('mustChangePassword', true);
            if (!form.getFieldValue('temporaryPassword')) {
                form.setFieldValue('temporaryPassword', generateTemporaryPassword());
            }
        } else {
            form.setFieldValue('sendEmail', true);
            form.setFieldValue('temporaryPassword', '');
        }
    };

    createEffect(() => {
        if (isExistingUser() && onboardingMode() === 'direct') {
            handleModeSwitch('invite');
        }
    });

    createEffect(() => {
        const meta = formMeta();
        props.onStateChange?.({
            mode: isExistingUser() ? 'invite' : onboardingMode(),
            isExistingUser: isExistingUser(),
            isAlreadyMember: isAlreadyMember(),
            canSubmit: !isAlreadyMember() && meta.canSubmit && !meta.isValidating,
        });
    });

    createEffect(() => {
        if (props.initialRoleName && props.roles && props.roles.length > 0) {
            const target = props.roles.find(r => r.name.toLowerCase() === props.initialRoleName?.toLowerCase());
            const currentRoles = form.getFieldValue('roleIds') ?? [];
            if (target && currentRoles.length === 0) {
                form.setFieldValue('roleIds', [target.id]);
            }
        }
    });

    const handleGeneratePassword = () => {
        const next = generateTemporaryPassword();
        form.setFieldValue('temporaryPassword', next);
        setShowPassword(true);
    };

    const handleCopyPassword = async () => {
        const val = tempPasswordValue();
        if (!val) return;
        const ok = await copyToClipboard(val);
        if (ok) toast.success('Contraseña temporal copiada');
    };

    return (
        <FormSubmissionContext.Provider value={hasAttemptedSubmit}>
            <form
                id={props.formId ?? 'user-create-form'}
                onSubmit={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setHasAttemptedSubmit(true);
                    if (isAlreadyMember() || !form.state.canSubmit || form.state.isValidating) return;
                    form.handleSubmit();
                }}
                class="flex flex-col gap-5 py-4"
            >
                {/* ═══ 0. Onboarding Mode (Compact SegmentedControl) ═══ */}
                <div class="space-y-1.5">
                    <FieldLabel
                        tooltip={
                            onboardingMode() === 'invite'
                                ? 'Envía un enlace de activación válido por 72h (también copiable al guardar)'
                                : 'Crea acceso inmediato asignando una contraseña temporal'
                        }
                    >
                        Método de acceso
                    </FieldLabel>
                    <SegmentedControl
                        value={isExistingUser() ? 'invite' : onboardingMode()}
                        onChange={(val: string) => {
                            if (val === 'invite' || val === 'direct') handleModeSwitch(val);
                        }}
                        disabled={props.isSubmitting}
                        class="w-full @sm:w-full"
                    >
                        <SegmentedControlIndicator />
                        <SegmentedControlItem value="invite">
                            <SegmentedControlItemInput />
                            <SegmentedControlItemLabel class="gap-1.5">
                                <MailIcon class="size-3.5" />
                                Invitación
                            </SegmentedControlItemLabel>
                        </SegmentedControlItem>
                        <SegmentedControlItem value="direct" disabled={isExistingUser()}>
                            <SegmentedControlItemInput />
                            <Tooltip
                                content={
                                    isExistingUser()
                                        ? 'Cuentas Zelys existentes requieren invitación por seguridad multi-empresa'
                                        : null
                                }
                            >
                                <SegmentedControlItemLabel class="gap-1.5">
                                    <KeyIcon class="size-3.5" />
                                    Acceso rápido
                                </SegmentedControlItemLabel>
                            </Tooltip>
                        </SegmentedControlItem>
                    </SegmentedControl>
                </div>

                {/* ═══ 1. User Identity ═══ */}
                <div class="space-y-5">
                    <form.Field name="email">
                        {(field) => (
                            <TextField.Root field={field} disabled={props.isSubmitting}>
                                <TextField.Label
                                    badge={
                                        <div class="flex items-center gap-1.5 min-h-5">
                                            <Show when={!checkQuery.isFetching && isExistingUser()}>
                                                <Tooltip content="Cuenta global detectada: recibirá una invitación para unirse a esta empresa">
                                                    <span>
                                                        <Badge size="sm" variant="success" class="animate-in fade-in">
                                                            <SparklesIcon class="size-3" />
                                                            {checkQuery.data?.username
                                                                ? `@${checkQuery.data.username}`
                                                                : 'Cuenta Zelys existente'}
                                                        </Badge>
                                                    </span>
                                                </Tooltip>
                                            </Show>

                                            <Show when={!checkQuery.isFetching && isAlreadyMember()}>
                                                <Badge size="sm" variant="warning" class="animate-in fade-in">
                                                    <AlertTriangleIcon class="size-3" />
                                                    {alreadyMemberStatus() === 'SUSPENDED'
                                                        ? 'Suspendido (restáuralo)'
                                                        : alreadyMemberStatus() === 'PENDING'
                                                            ? 'Invitación pendiente'
                                                            : 'Ya es miembro'}
                                                </Badge>
                                            </Show>
                                        </div>
                                    }
                                >
                                    Correo electrónico *
                                </TextField.Label>

                                <TextField.Input
                                    type="email"
                                    placeholder="ej. colaborador@empresa.com"
                                    autocomplete="email"
                                    loading={checkQuery.isFetching}
                                    onBlur={flushEmailCheck}
                                />
                                <TextField.ErrorMessage />
                            </TextField.Root>
                        )}
                    </form.Field>

                    {/* Optional username for new users */}
                    <Show when={!isExistingUser()}>
                        <form.Field name="username">
                            {(field) => (
                                <TextField.Root field={field} disabled={props.isSubmitting || isAlreadyMember()}>
                                    <TextField.Label
                                        optional
                                        tooltip="Si se deja vacío se genera automáticamente desde el correo"
                                    >
                                        Nombre de usuario
                                    </TextField.Label>
                                    <TextField.Input
                                        type="text"
                                        placeholder="ej. maria.perez"
                                        autocomplete="off"
                                    />
                                    <TextField.ErrorMessage />
                                </TextField.Root>
                            )}
                        </form.Field>
                    </Show>
                </div>

                {/* ═══ 1B. Direct Mode: Temporary Password & Compact Options ═══ */}
                <Show when={onboardingMode() === 'direct' && !isExistingUser()}>
                    <div class="rounded-xl border border-border bg-surface/35 p-4 space-y-3 animate-in fade-in duration-150">
                        <form.Field name="temporaryPassword">
                            {(field) => (
                                <div class="pb-4">
                                    <TextField.Root field={field} disabled={props.isSubmitting || isAlreadyMember()}>
                                        <TextField.Label>Contraseña temporal *</TextField.Label>
                                        <div class="flex items-center gap-1.5">
                                            <div class="relative flex-1">
                                                <TextField.Input
                                                    type={showPassword() ? 'text' : 'password'}
                                                    placeholder="Mínimo 8 caracteres"
                                                    autocomplete="new-password"
                                                    class="font-mono pr-9"
                                                />
                                                <button
                                                    type="button"
                                                    tabIndex={-1}
                                                    onClick={() => setShowPassword(v => !v)}
                                                    class="absolute right-2.5 top-1/2 -translate-y-1/2 text-muted hover:text-text"
                                                    title={showPassword() ? 'Ocultar contraseña' : 'Mostrar contraseña'}
                                                >
                                                    <Show when={showPassword()} fallback={<EyeIcon class="size-4" />}>
                                                        <EyeOffIcon class="size-4" />
                                                    </Show>
                                                </button>
                                            </div>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                onClick={handleGeneratePassword}
                                                disabled={props.isSubmitting}
                                                title="Generar contraseña segura"
                                            >
                                                <RotateCwIcon class="size-4" />
                                                <span class="hidden sm:inline">Generar</span>
                                            </Button>
                                            <Button
                                                type="button"
                                                variant="outline"
                                                size="sm"
                                                onClick={handleCopyPassword}
                                                disabled={!tempPasswordValue()}
                                                title="Copiar contraseña"
                                            >
                                                <CopyIcon class="size-4" />
                                            </Button>
                                        </div>
                                        <TextField.ErrorMessage />
                                    </TextField.Root>
                                </div>
                            )}
                        </form.Field>

                        <div class="space-y-2.5">
                            <form.Field name="mustChangePassword">
                                {(field) => (
                                    <label class="flex items-center gap-2.5 text-xs text-text cursor-pointer">
                                        <Checkbox
                                            checked={Boolean(field().state.value)}
                                            disabled={props.isSubmitting}
                                            onChange={(checked) => field().handleChange(checked)}
                                        />
                                        <span>Exigir cambio de clave al primer ingreso</span>
                                    </label>
                                )}
                            </form.Field>

                            <form.Field name="sendEmail">
                                {(field) => (
                                    <label class="flex items-center gap-2.5 text-xs text-text cursor-pointer">
                                        <Checkbox
                                            checked={Boolean(field().state.value)}
                                            disabled={props.isSubmitting}
                                            onChange={(checked) => field().handleChange(checked)}
                                        />
                                        <span>Notificar acceso por correo</span>
                                        <Tooltip content="Por seguridad el correo no incluye la clave; podrás copiarla al guardar">
                                            <InfoIcon class="size-3.5 text-muted hover:text-primary cursor-help shrink-0" />
                                        </Tooltip>
                                    </label>
                                )}
                            </form.Field>
                        </div>
                    </div>
                </Show>

                {/* ═══ 1C. Invite Mode: Single Compact Checkbox ═══ */}
                <Show when={onboardingMode() === 'invite' || isExistingUser()}>
                    <form.Field name="sendEmail">
                        {(field) => (
                            <label class="flex items-center gap-2.5 text-xs text-text cursor-pointer ml-1">
                                <Checkbox
                                    checked={field().state.value ?? true}
                                    disabled={props.isSubmitting}
                                    onChange={(checked) => field().handleChange(checked)}
                                />
                                <span>Enviar invitación por correo automáticamente</span>
                                <Tooltip content="Enlace de activación válido por 72h; también podrás copiarlo al finalizar">
                                    <InfoIcon class="size-3.5 text-muted hover:text-primary cursor-help shrink-0" />
                                </Tooltip>
                            </label>
                        )}
                    </form.Field>
                </Show>

                {/* ═══ 2. Entity picker (Optional Employee link) ═══ */}
                <form.Field name="entityId">
                    {(field) => (
                        <EntitySelect
                            value={field().state.value}
                            onChange={(id) => field().handleChange(id)}
                            label="Persona vinculada"
                            optional
                            tooltip="Asocia la cuenta a una ficha de empleado existente"
                            placeholder="Buscar empleado por nombre o identificación..."
                            isEmployee={true}
                            disabled={props.isSubmitting || isAlreadyMember()}
                            field={field()}
                            initialEntity={props.initialEntity}
                        />
                    )}
                </form.Field>

                {/* ═══ 3. Role selection ═══ */}
                <form.Field
                    name="roleIds"
                    validators={{
                        onSubmit: ({ value }) => (!value || value.length === 0) ? 'Debes asignar al menos un rol al usuario' : undefined,
                    }}
                >
                    {(field) => {
                        const hasError = () => hasFieldError(field(), hasAttemptedSubmit());
                        const errorMsg = () => getFieldError(field()) || 'Debes asignar al menos un rol al usuario';

                        return (
                            <div class="space-y-1">
                                <UserRolePicker
                                    roles={props.roles}
                                    rolesLoading={props.rolesLoading}
                                    selectedRoleIds={field().state.value ?? []}
                                    onChange={(ids: number[]) => {
                                        field().handleChange(ids);
                                        field().handleBlur();
                                    }}
                                    disabled={props.isSubmitting || isAlreadyMember()}
                                    freeAccountantAvailable={props.freeAccountantSeatAvailable}
                                />

                                <Show when={hasError()}>
                                    <p class="text-xs text-danger font-medium mt-1 animate-in fade-in duration-150" role="alert">
                                        {String(errorMsg())}
                                    </p>
                                </Show>
                            </div>
                        );
                    }}
                </form.Field>
            </form>
        </FormSubmissionContext.Provider>
    );
};

export default UserCreateForm;
