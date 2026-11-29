import { Component, createSignal, Show, createEffect, onMount } from 'solid-js';
import { toast } from 'solid-sonner';
import { useNavigate, useSearch } from '@tanstack/solid-router';
import { createForm } from '@tanstack/solid-form';
import {
    RegisterStep1Schema,
    RegisterStep2Schema,
    suggestUsername,
    type RegisterStep1Data,
    type RegisterStep2Data,
} from '@app/schema/frontend';
import { SAAS_PLAN_IDS, type SaasPlanId } from '@app/schema/enums';
import { authApi } from '@modules/auth/api/auth.api';
import { activateNewTenantAndRedirect } from '../utils/resolve-routing';
import { actions, useAuth } from '@modules/auth/store/auth.store';
import TextField from '@form/TextField';
import Button from '@form/Button';
import AuthCard from '../components/AuthCard';
import OAuthButtons from '../components/OAuthButtons';
import PasswordFieldWithMeter from '../components/PasswordFieldWithMeter';
import { FormSubmissionContext } from '@shared/ui/form/form.types';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import CompanyFields from '../components/CompanyFields';
import type { CompanyAvailabilityHandle } from '@shared/ui/form/company/CompanyGeneralFields';
import AuthStepper from '../components/AuthStepper';
import Turnstile, { type TurnstileHandle } from '@shared/ui/Turnstile';
import CompanySummaryCard from '../components/CompanySummaryCard';
import { createUsernameAvailabilityCheck, createEmailAvailabilityCheck } from '@shared/ui/form/validators/availability.validators';
import { PlanSelector, resolvePlanSummary } from '../components/PlanSelector';
import { Badge } from '@shared/ui/display/Badge';

const DRAFT_STORAGE_KEY = 'zelys_register_draft_v1';

interface RegisterDraft {
    step1?: Omit<RegisterStep1Data, 'password'>;
    step2?: Partial<RegisterStep2Data>;
    planId?: SaasPlanId;
}

function loadDraft(): RegisterDraft | null {
    if (typeof sessionStorage === 'undefined') return null;
    try {
        const raw = sessionStorage.getItem(DRAFT_STORAGE_KEY);
        if (!raw) return null;
        return JSON.parse(raw) as RegisterDraft;
    } catch {
        return null;
    }
}

function saveDraft(draft: RegisterDraft): void {
    if (typeof sessionStorage === 'undefined') return;
    try {
        sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(draft));
    } catch {
        /* Quota or private mode — non-critical */
    }
}

function clearDraft(): void {
    if (typeof sessionStorage === 'undefined') return;
    try {
        sessionStorage.removeItem(DRAFT_STORAGE_KEY);
    } catch {}
}

const Register: Component = () => {
    const navigate = useNavigate();
    const search = useSearch({ from: '/auth-layout/register' });
    const auth = useAuth();
    const isOAuthUser = () => auth.isAuthenticated() && !auth.user()?.companySlug;

    const existingDraft = loadDraft();

    const initialPlanFromUrl = (): SaasPlanId => {
        const raw = search()?.plan;
        if (raw && SAAS_PLAN_IDS.includes(raw as SaasPlanId)) {
            return raw as SaasPlanId;
        }
        return existingDraft?.planId && SAAS_PLAN_IDS.includes(existingDraft.planId)
            ? existingDraft.planId
            : 'free';
    };

    const [step, setStep] = createSignal(0);
    const [step1Submitted, setStep1Submitted] = createSignal(false);
    const [step2Submitted, setStep2Submitted] = createSignal(false);
    const [usernameManuallyEdited, setUsernameManuallyEdited] = createSignal(Boolean(existingDraft?.step1?.username));
    const [selectedPlanId, setSelectedPlanId] = createSignal<SaasPlanId>(initialPlanFromUrl());
    const [submitting, setSubmitting] = createSignal(false);

    // Turnstile handle — executed on-demand in confirmation step
    let turnstileRef: TurnstileHandle | undefined;
    let companyAvailabilityHandle: CompanyAvailabilityHandle | undefined;

    // Fine-grained reactive availability checks (created ONCE outside JSX — 0ms cached submit)
    const usernameCheck = createUsernameAvailabilityCheck({
        enabled: () => !isOAuthUser(),
    });
    const emailCheck = createEmailAvailabilityCheck({
        enabled: () => !isOAuthUser(),
    });

    // ─── Handle OAuth return errors & rehydrate cached availability for saved drafts ───
    onMount(() => {
        if (existingDraft?.step1?.username) {
            usernameCheck.check(existingDraft.step1.username);
        }
        if (existingDraft?.step1?.email) {
            emailCheck.check(existingDraft.step1.email);
        }

        const errorParam = search()?.error;
        if (errorParam) {
            toast.error(getFriendlyErrorMessage(errorParam, 'No se pudo completar el registro con el proveedor externo.'));
            navigate({
                to: '/register',
                search: (prev: any) => {
                    const next = { ...prev };
                    delete next.error;
                    delete next.error_description;
                    return next;
                },
                replace: true,
            });
        }
    });

    // ─── STEP 1 FORM (User — Cédula obligatoria, sin acordeón, username auto-sugerido editable) ───
    const step1Form = createForm(() => ({
        defaultValues: {
            fullName: auth.user()?.name || auth.user()?.username || existingDraft?.step1?.fullName || '',
            username: auth.user()?.username || existingDraft?.step1?.username || '',
            cedula: existingDraft?.step1?.cedula || '',
            phone: existingDraft?.step1?.phone || '',
            email: auth.user()?.email || existingDraft?.step1?.email || '',
            password: '',
        } as RegisterStep1Data,
        validators: {
            onChange: RegisterStep1Schema,
            onSubmit: RegisterStep1Schema,
        },
        onSubmit: async ({ value }) => {
            const [userErr, emailErr] = await Promise.all([
                usernameCheck.ensureChecked(value.username),
                emailCheck.ensureChecked(value.email),
            ]);
            if (userErr || emailErr) return;

            saveDraft({
                step1: {
                    fullName: value.fullName,
                    username: value.username,
                    cedula: value.cedula,
                    phone: value.phone,
                    email: value.email,
                },
                step2: step2Form.state.values,
                planId: selectedPlanId(),
            });
            setStep(1);
        },
    }));

    // Auto-suggest username from fullName / email while untouched by user
    const maybeSuggestUsername = (nameVal: string, emailVal: string) => {
        if (isOAuthUser() || usernameManuallyEdited()) return;
        const suggested = suggestUsername(nameVal, emailVal);
        if (suggested && suggested !== step1Form.getFieldValue('username')) {
            step1Form.setFieldValue('username', suggested);
            usernameCheck.check(suggested);
        }
    };

    // Auto-redirect authenticated users who already belong to a company to /create-company
    createEffect(() => {
        if (auth.isAuthenticated() && (auth.user()?.companySlug || (auth.user()?.companyId && auth.user()?.companyId !== 0))) {
            navigate({ to: '/create-company', replace: true });
        }
    });

    // Auto-advance OAuth users directly to Company step once session hydrates
    createEffect(() => {
        if (isOAuthUser() && step() === 0) {
            const u = auth.user();
            if (u) {
                step1Form.setFieldValue('fullName', u.name || u.username || '');
                step1Form.setFieldValue('username', u.username || '');
                step1Form.setFieldValue('email', u.email || '');
                setStep(1);
                toast.info(`¡Hola ${u.name || u.username || ''}! Completa los datos de tu empresa para comenzar.`);
            }
        }
    });

    const handleCancelOAuth = async () => {
        try {
            clearDraft();
            await actions.logout();
            toast.info('Registro cancelado. Sesión cerrada.');
            navigate({ to: '/login', search: { redirect: undefined }, replace: true });
        } catch {
            toast.error('Error al cerrar la sesión');
        }
    };

    // ─── STEP 2 FORM (Company) ───
    const step2Form = createForm(() => ({
        defaultValues: {
            slug: existingDraft?.step2?.slug || '',
            ruc: existingDraft?.step2?.ruc || '',
            businessName: existingDraft?.step2?.businessName || '',
            tradeName: existingDraft?.step2?.tradeName || undefined,
            businessType: existingDraft?.step2?.businessType || '',
            mainAddress: existingDraft?.step2?.mainAddress || undefined,
            taxRegimeType: existingDraft?.step2?.taxRegimeType || ('GENERAL' as const),
            obligadoContabilidad: existingDraft?.step2?.obligadoContabilidad ?? false,
            contribuyenteEspecial: existingDraft?.step2?.contribuyenteEspecial || undefined,
        } as RegisterStep2Data,
        validators: {
            onChange: RegisterStep2Schema,
            onSubmit: RegisterStep2Schema,
        },
        onSubmit: async ({ value }) => {
            if (companyAvailabilityHandle && !(await companyAvailabilityHandle.ensureChecked())) {
                return;
            }
            if (!isOAuthUser()) {
                const s1 = step1Form.state.values;
                saveDraft({
                    step1: {
                        fullName: s1.fullName,
                        username: s1.username,
                        cedula: s1.cedula,
                        phone: s1.phone,
                        email: s1.email,
                    },
                    step2: value,
                    planId: selectedPlanId(),
                });
            }
            setStep(2);
        },
    }));

    // ─── Final Submit ───
    const handleFinalSubmit = async () => {
        const s1 = step1Form.state.values;
        const s2 = step2Form.state.values;
        setSubmitting(true);
        try {
            const turnstileToken = await turnstileRef!.getToken();

            if (isOAuthUser()) {
                await authApi.createCompany({
                    slug: s2.slug,
                    ruc: s2.ruc,
                    businessName: s2.businessName,
                    tradeName: s2.tradeName || undefined,
                    businessType: s2.businessType || undefined,
                    mainAddress: s2.mainAddress || undefined,
                    obligadoContabilidad: s2.obligadoContabilidad || undefined,
                    contribuyenteEspecial: s2.contribuyenteEspecial || undefined,
                    taxRegimeType: s2.taxRegimeType || undefined,
                    phone: s1.phone || undefined,
                    cedula: s1.cedula || undefined,
                    planId: selectedPlanId(),
                    turnstileToken,
                });

                clearDraft();
                toast.success('¡Empresa creada exitosamente!');

                const navigatedLocally = await activateNewTenantAndRedirect(s2.slug);
                if (navigatedLocally) {
                    navigate({ to: '/dashboard', replace: true });
                }
                return;
            }

            // Standard Email + Password Registration
            await authApi.register({
                fullName: s1.fullName,
                username: s1.username,
                cedula: s1.cedula,
                email: s1.email,
                password: s1.password,
                phone: s1.phone || undefined,
                slug: s2.slug,
                ruc: s2.ruc,
                businessName: s2.businessName,
                tradeName: s2.tradeName || undefined,
                businessType: s2.businessType || undefined,
                mainAddress: s2.mainAddress || undefined,
                obligadoContabilidad: s2.obligadoContabilidad || undefined,
                contribuyenteEspecial: s2.contribuyenteEspecial || undefined,
                taxRegimeType: s2.taxRegimeType || undefined,
                planId: selectedPlanId(),
                turnstileToken,
            });

            clearDraft();
            // Cooldown mirrors the initial verification email just sent by POST /api/tenants/register
            sessionStorage.setItem('resend_cooldown_until', String(Date.now() + 60_000));
            toast.success('¡Cuenta creada! Revisa tu correo electrónico para activarla.');
            navigate({
                to: '/verify-email',
                search: {
                    email: s1.email.trim().toLowerCase(),
                    slug: s2.slug.trim().toLowerCase(),
                },
                replace: true,
            });
        } catch (err: any) {
            turnstileRef?.reset();
            toast.error(getFriendlyErrorMessage(err, 'Error al registrar la empresa'));
        } finally {
            setSubmitting(false);
        }
    };

    const stepperSteps = () => isOAuthUser() ? ['Empresa', 'Plan', 'Confirmar'] : ['Usuario', 'Empresa', 'Plan', 'Confirmar'];
    const currentStepIndex = () => isOAuthUser() ? Math.max(0, step() - 1) : step();
    const handleStepperJump = (displayIdx: number) => {
        if (submitting()) return;
        const targetInternalStep = isOAuthUser() ? displayIdx + 1 : displayIdx;
        if (targetInternalStep < step()) {
            setStep(targetInternalStep);
        }
    };

    return (
        <AuthCard width={step() === 2 ? 'wide' : 'medium'}>
            <AuthStepper
                steps={stepperSteps()}
                current={currentStepIndex()}
                onStepClick={handleStepperJump}
            />

            {/* ─── STEP 1: User (OAuth on top, mandatory Cédula, NO accordion, 4 ergonomic rows) ─── */}
            <Show when={step() === 0}>
                <div class="mb-5">
                    <h2 class="text-xl sm:text-2xl font-bold text-heading tracking-tight">Crear cuenta</h2>
                    <p class="text-muted text-sm mt-1">Comienza gratis con Google, Microsoft o con tus datos personales</p>
                </div>

                {/* 1-Click OAuth Social Providers first (2026 conversion standard) */}
                <Show when={!isOAuthUser()}>
                    <OAuthButtons mode="register" />

                    <div class="relative flex items-center justify-center my-5">
                        <div class="grow border-t border-border/80" />
                        <span class="px-3 text-[11px] text-muted font-medium uppercase tracking-wider">
                            o regístrate con tu correo
                        </span>
                        <div class="grow border-t border-border/80" />
                    </div>
                </Show>

                <FormSubmissionContext.Provider value={step1Submitted}>
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            setStep1Submitted(true);
                            step1Form.handleSubmit();
                        }}
                        class="flex flex-col gap-y-6"
                        novalidate
                    >
                        {/* Row 1: Full Name + Username */}
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 gap-y-6 items-start">
                            <step1Form.Field name="fullName" children={(f) => (
                                <TextField.Root field={f}>
                                    <TextField.Label>Nombre completo *</TextField.Label>
                                    <TextField.Input
                                        type="text"
                                        placeholder="Ej: Juan Pérez"
                                        autocomplete="name"
                                        onBlur={() =>
                                            maybeSuggestUsername(
                                                String(f().state.value || ''),
                                                String(step1Form.getFieldValue('email') || ''),
                                            )
                                        }
                                    />
                                    <TextField.ErrorMessage />
                                </TextField.Root>
                            )} />

                            <step1Form.Field
                                name="username"
                                children={(f) => (
                                    <TextField.Root
                                        field={f}
                                        validationState={usernameCheck.error() ? 'invalid' : undefined}
                                    >
                                        <TextField.Label
                                            badge={
                                                <Show when={usernameCheck.isAvailable()}>
                                                    <span class="text-[11px] font-semibold text-success">✓ Disponible</span>
                                                </Show>
                                            }
                                        >
                                            Nombre de usuario *
                                        </TextField.Label>
                                        <TextField.Input
                                            type="text"
                                            placeholder="ej: juan.perez"
                                            autocomplete="username"
                                            loading={usernameCheck.isChecking}
                                            onInput={(e) => {
                                                setUsernameManuallyEdited(true);
                                                const raw = e.currentTarget.value;
                                                const v = raw.toLowerCase().replace(/[^a-z0-9._-]/g, '');
                                                if (v !== raw) {
                                                    e.currentTarget.value = v;
                                                    f().handleChange(v);
                                                }
                                                usernameCheck.check(v);
                                            }}
                                        />
                                        <TextField.ErrorMessage>{usernameCheck.error()}</TextField.ErrorMessage>
                                    </TextField.Root>
                                )}
                            />
                        </div>

                        {/* Row 2: Mandatory Cédula + Optional Phone */}
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 gap-y-6 items-start">
                            <step1Form.Field name="cedula" children={(f) => (
                                <TextField.Root field={f}>
                                    <TextField.Label>Cédula *</TextField.Label>
                                    <TextField.Input
                                        type="text"
                                        inputMode="numeric"
                                        maxLength={10}
                                        placeholder="0912345678"
                                        onInput={(e) => {
                                            const raw = e.currentTarget.value;
                                            const v = raw.replace(/\D/g, '').slice(0, 10);
                                            if (v !== raw) {
                                                e.currentTarget.value = v;
                                                f().handleChange(v);
                                            }
                                        }}
                                    />
                                    <TextField.ErrorMessage />
                                </TextField.Root>
                            )} />

                            <step1Form.Field name="phone" children={(f) => (
                                <TextField.Root field={f}>
                                    <TextField.Label optional>Teléfono</TextField.Label>
                                    <TextField.Input
                                        type="tel"
                                        inputMode="numeric"
                                        maxLength={10}
                                        placeholder="0999999999"
                                        onInput={(e) => {
                                            const raw = e.currentTarget.value;
                                            const v = raw.replace(/\D/g, '').slice(0, 10);
                                            if (v !== raw) {
                                                e.currentTarget.value = v;
                                                f().handleChange(v);
                                            }
                                        }}
                                    />
                                    <TextField.ErrorMessage />
                                </TextField.Root>
                            )} />
                        </div>

                        {/* Row 3: Full-width Email (prevents truncation of long addresses) */}
                        <step1Form.Field
                            name="email"
                            children={(f) => (
                                <TextField.Root
                                    field={f}
                                    validationState={emailCheck.error() ? 'invalid' : undefined}
                                >
                                    <TextField.Label
                                        badge={
                                            <Show when={emailCheck.isAvailable()}>
                                                <span class="text-[11px] font-semibold text-success">✓ Disponible</span>
                                            </Show>
                                        }
                                    >
                                        Correo electrónico *
                                    </TextField.Label>
                                    <TextField.Input
                                        type="email"
                                        placeholder="correo@empresa.com"
                                        autocomplete="email"
                                        disabled={isOAuthUser()}
                                        loading={emailCheck.isChecking}
                                        onInput={(e) => {
                                            emailCheck.check(e.currentTarget.value);
                                        }}
                                        onBlur={() =>
                                            maybeSuggestUsername(
                                                String(step1Form.getFieldValue('fullName') || ''),
                                                String(f().state.value || ''),
                                            )
                                        }
                                    />
                                    <TextField.ErrorMessage>{emailCheck.error()}</TextField.ErrorMessage>
                                </TextField.Root>
                            )}
                        />

                        {/* Row 4: Full-width Password + PasswordStrengthMeter (Zero-CLS & Zero-Overlap) */}
                        <Show when={!isOAuthUser()}>
                            <step1Form.Field name="password" children={(f) => (
                                <PasswordFieldWithMeter field={f} />
                            )} />
                        </Show>

                        <step1Form.Subscribe
                            selector={(s) => ({
                                isSubmitting: s.isSubmitting,
                                isDirty: s.isDirty,
                                canSubmit: s.canSubmit,
                            })}
                            children={(s) => (
                                <Button
                                    class="mt-1 font-semibold"
                                    type="submit"
                                    radius="xl"
                                    fullWidth
                                    disabled={
                                        (!isOAuthUser() && !existingDraft?.step1 && !s().isDirty) ||
                                        s().isSubmitting ||
                                        !s().canSubmit ||
                                        usernameCheck.status() === 'taken' ||
                                        emailCheck.status() === 'taken'
                                    }
                                    loading={usernameCheck.isChecking() || emailCheck.isChecking()}
                                    loadingText="Verificando disponibilidad…"
                                >
                                    Siguiente: Datos de empresa
                                </Button>
                            )}
                        />

                        <div class="text-sm text-muted text-center">
                            ¿Ya tienes cuenta?{' '}
                            <a
                                href="/login"
                                class="text-primary hover:underline font-medium"
                                onClick={(e) => {
                                    e.preventDefault();
                                    navigate({ to: '/login', search: { redirect: undefined } });
                                }}
                            >
                                Inicia sesión
                            </a>
                        </div>
                    </form>
                </FormSubmissionContext.Provider>
            </Show>

            {/* ─── STEP 2: Company ─── */}
            <Show when={step() === 1}>
                <Show when={isOAuthUser()}>
                    <div class="flex items-center justify-between gap-3 p-3 mb-4 rounded-xl bg-primary/10 border border-primary/20 text-primary text-xs font-medium">
                        <div class="flex items-center gap-2 min-w-0">
                            <span class="size-2 rounded-full bg-primary animate-pulse shrink-0" />
                            <span class="truncate">Autenticado como <strong>{auth.user()?.email}</strong></span>
                        </div>
                        <Badge variant="primary" onClick={handleCancelOAuth} class="cursor-pointer hover:bg-primary/20 transition-colors text-[11px]">
                            Salir
                        </Badge>
                    </div>
                </Show>

                <div class="mb-5">
                    <h2 class="text-xl sm:text-2xl font-bold text-heading tracking-tight">Datos de empresa</h2>
                    <p class="text-muted text-sm mt-1">Configura la información fiscal y comercial de tu negocio</p>
                </div>

                <FormSubmissionContext.Provider value={step2Submitted}>
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            setStep2Submitted(true);
                            step2Form.handleSubmit();
                        }}
                        class="flex flex-col gap-y-6"
                        novalidate
                    >
                        <CompanyFields
                            form={step2Form}
                            stepSubmitted={step2Submitted}
                            availabilityRef={(handle) => { companyAvailabilityHandle = handle; }}
                        />

                        <div class="flex items-center gap-3 mt-2 pt-4 border-t border-border">
                            <Show
                                when={!isOAuthUser()}
                                fallback={
                                    <Button variant="outline" radius="xl" type="button" onClick={handleCancelOAuth}>
                                        Cancelar
                                    </Button>
                                }
                            >
                                <Button variant="outline" radius="xl" type="button" onClick={() => setStep(0)}>
                                    Atrás
                                </Button>
                            </Show>
                            <step2Form.Subscribe
                                selector={(s) => ({
                                    isSubmitting: s.isSubmitting,
                                    canSubmit: s.canSubmit,
                                })}
                                children={(s) => (
                                    <Button
                                        type="submit"
                                        radius="xl"
                                        fullWidth
                                        class="font-semibold"
                                        disabled={!s().canSubmit || s().isSubmitting}
                                        loading={Boolean(companyAvailabilityHandle?.isChecking())}
                                        loadingText="Verificando disponibilidad…"
                                    >
                                        Siguiente: Elegir plan
                                    </Button>
                                )}
                            />
                        </div>
                    </form>
                </FormSubmissionContext.Provider>
            </Show>

            {/* ─── STEP 3: Plan Selection (adaptive wide step) ─── */}
            <Show when={step() === 2}>
                <div class="space-y-5">
                    <PlanSelector
                        selectedPlanId={selectedPlanId()}
                        onPlanChange={(planId) => {
                            setSelectedPlanId(planId);
                            if (!isOAuthUser()) {
                                const s1 = step1Form.state.values;
                                saveDraft({
                                    step1: {
                                        fullName: s1.fullName,
                                        username: s1.username,
                                        cedula: s1.cedula,
                                        phone: s1.phone,
                                        email: s1.email,
                                    },
                                    step2: step2Form.state.values,
                                    planId,
                                });
                            }
                        }}
                    />

                    <div class="flex items-center justify-between gap-3 pt-4 border-t border-border">
                        <Button variant="outline" radius="xl" type="button" onClick={() => setStep(1)}>
                            Atrás
                        </Button>
                        <Button type="button" radius="xl" class="font-semibold" onClick={() => setStep(3)}>
                            Continuar a confirmación
                        </Button>
                    </div>
                </div>
            </Show>

            {/* ─── STEP 4: Confirmation ─── */}
            <Show when={step() === 3}>
                <div class="mb-4">
                    <h2 class="text-xl sm:text-2xl font-bold text-heading tracking-tight">Confirmar registro</h2>
                    <p class="text-muted text-sm mt-1">
                        {isOAuthUser()
                            ? 'Revisa los datos antes de crear y activar tu espacio de trabajo'
                            : 'Revisa los datos antes de crear tu cuenta y enviar tu enlace de verificación'}
                    </p>
                </div>

                <div class="space-y-4">
                    {/* User Summary */}
                    <div class="bg-card-alt border border-border rounded-xl p-4 space-y-2">
                        <div class="flex items-center justify-between gap-2">
                            <h3 class="text-sm font-semibold text-primary flex items-center gap-2">
                                <svg class="w-4 h-4" viewBox="0 0 20 20" fill="currentColor">
                                    <path fill-rule="evenodd" d="M10 9a3 3 0 100-6 3 3 0 000 6zm-7 9a7 7 0 1114 0H3z" clip-rule="evenodd" />
                                </svg>
                                Datos del Usuario
                            </h3>
                            <Show when={!isOAuthUser()}>
                                <button
                                    type="button"
                                    onClick={() => setStep(0)}
                                    class="text-xs text-primary hover:underline font-medium cursor-pointer"
                                >
                                    Editar
                                </button>
                            </Show>
                        </div>
                        <div class="grid grid-cols-2 gap-x-4 gap-y-2 text-sm pt-1">
                            <span class="text-muted">Nombre:</span><span class="text-text font-medium">{step1Form.state.values.fullName}</span>
                            <span class="text-muted">Usuario:</span><span class="text-text font-medium">@{step1Form.state.values.username}</span>
                            <span class="text-muted">Email:</span><span class="text-text font-medium break-all">{step1Form.state.values.email}</span>
                            <Show when={step1Form.state.values.cedula}><span class="text-muted">Cédula:</span><span class="text-text font-mono text-xs">{step1Form.state.values.cedula}</span></Show>
                            <Show when={step1Form.state.values.phone}><span class="text-muted">Teléfono:</span><span class="text-text">{step1Form.state.values.phone}</span></Show>
                        </div>
                    </div>

                    {/* Company + Plan Summary */}
                    <CompanySummaryCard
                        data={step2Form.state.values}
                        onEditCompany={() => setStep(1)}
                        plan={{
                            ...resolvePlanSummary(selectedPlanId()),
                            onEdit: () => setStep(2),
                        }}
                    />
                </div>

                {/* Cloudflare Turnstile */}
                <Turnstile
                    action={isOAuthUser() ? 'tenant_onboarding' : 'register'}
                    ref={(handle) => { turnstileRef = handle; }}
                />

                <div class="flex items-center gap-3 pt-4 border-t border-border mt-4">
                    <Button
                        variant="outline"
                        radius="xl"
                        type="button"
                        onClick={() => setStep(2)}
                        disabled={submitting()}
                    >
                        Atrás
                    </Button>
                    <Button
                        radius="xl"
                        fullWidth
                        class="font-semibold"
                        disabled={submitting()}
                        loading={submitting()}
                        loadingText={isOAuthUser() ? 'Creando empresa…' : 'Creando cuenta…'}
                        onClick={handleFinalSubmit}
                    >
                        {isOAuthUser() ? 'Crear y activar empresa' : 'Crear cuenta y verificar correo'}
                    </Button>
                </div>
            </Show>
        </AuthCard>
    );
};

export default Register;
