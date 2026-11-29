import { Component, createSignal, Show } from 'solid-js';
import { toast } from 'solid-sonner';
import { useNavigate } from '@tanstack/solid-router';
import { createForm } from '@tanstack/solid-form';
import { RegisterStep2Schema, type RegisterStep2Data } from '@app/schema/frontend';
import { API_ERROR_CODES } from '@app/schema/errors';
import { authApi } from '@modules/auth/api/auth.api';
import { activateNewTenantAndRedirect } from '../utils/resolve-routing';
import { useAuth } from '@modules/auth/store/auth.store';
import Button from '@form/Button';
import { FormSubmissionContext } from '@shared/ui/form/form.types';
import Turnstile, { type TurnstileHandle } from '@shared/ui/Turnstile';
import { ApiError, getFriendlyErrorMessage } from '@shared/utils/api-errors';
import CompanyFields from '../components/CompanyFields';
import CompanySummaryCard from '../components/CompanySummaryCard';
import AuthStepper from '../components/AuthStepper';
import MfaStepUpDialog from '../components/MfaStepUpDialog';
import { ScrollArea } from '@/layout/components/ScrollArea';
import { Badge } from '@shared/ui/display/Badge';
import { PlanSelector, resolvePlanSummary } from '../components/PlanSelector';
import type { SaasPlanId } from '@app/schema/enums';

export const CreateCompany: Component = () => {
    const navigate = useNavigate();
    const auth = useAuth();

    const [step, setStep] = createSignal(0);
    const [stepSubmitted, setStepSubmitted] = createSignal(false);
    const [submitting, setSubmitting] = createSignal(false);
    const [mfaModalOpen, setMfaModalOpen] = createSignal(false);

    // Turnstile (on-demand execution on submit)
    let turnstileRef: TurnstileHandle | undefined;

    const [selectedPlanId, setSelectedPlanId] = createSignal<SaasPlanId>('free');

    const form = createForm(() => ({
        defaultValues: {
            slug: '',
            ruc: '',
            businessName: '',
            tradeName: undefined,
            businessType: '',
            mainAddress: undefined,
            taxRegimeType: 'GENERAL' as const,
            obligadoContabilidad: false,
            contribuyenteEspecial: undefined,
        } as RegisterStep2Data,
        validators: {
            onChange: RegisterStep2Schema,
            onSubmit: RegisterStep2Schema,
        },
        onSubmit: async () => {
            setStep(1);
        },
    }));

    const handleCreateCompany = async () => {
        const values = form.state.values;
        setSubmitting(true);
        try {
            const turnstileToken = await turnstileRef!.getToken();
            await authApi.createCompany({
                slug: values.slug,
                ruc: values.ruc,
                businessName: values.businessName,
                tradeName: values.tradeName || undefined,
                businessType: values.businessType || undefined,
                mainAddress: values.mainAddress || undefined,
                obligadoContabilidad: values.obligadoContabilidad || undefined,
                contribuyenteEspecial: values.contribuyenteEspecial || undefined,
                taxRegimeType: values.taxRegimeType || undefined,
                planId: selectedPlanId(),
                turnstileToken,
            });

            toast.success(`¡Empresa "${values.businessName}" creada exitosamente!`);

            const navigatedLocally = await activateNewTenantAndRedirect(values.slug);
            if (navigatedLocally) {
                navigate({ to: '/dashboard', replace: true });
            }
        } catch (err: any) {
            turnstileRef?.reset();
            if (err instanceof ApiError && err.code === API_ERROR_CODES.MFA_STEP_UP_REQUIRED) {
                setMfaModalOpen(true);
                return;
            }
            toast.error(getFriendlyErrorMessage(err, 'Error al registrar la nueva empresa'));
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <ScrollArea resetKey={step()}>
            <div class={`mx-auto py-8 px-4 sm:px-6 transition-[max-width] duration-300 ease-out ${step() === 1 ? 'max-w-5xl' : 'max-w-2xl'}`}>
                <div class="p-6 sm:p-8 bg-card border border-border rounded-2xl shadow-xl">
                    {/* Header */}
                    <div class="mb-6 pb-4 border-b border-border">
                        <div class="flex items-center justify-between">
                            <div>
                                <h1 class="text-2xl font-bold text-heading">Registrar nueva empresa</h1>
                                <p class="text-muted text-sm mt-1">
                                    Crea y aprovisiona un nuevo espacio de trabajo independiente para tu cuenta.
                                </p>
                            </div>
                            <div class="hidden sm:flex items-center gap-2">
                                <Badge variant="primary" class="gap-1.5 px-3 py-1 text-xs">
                                    <span class="size-2 rounded-full bg-primary animate-pulse" />
                                    <span>{auth.user()?.email}</span>
                                </Badge>
                            </div>
                        </div>
                    </div>

                    <AuthStepper
                        steps={['Empresa', 'Plan', 'Confirmar']}
                        current={step()}
                        onStepClick={(idx) => {
                            if (!submitting() && idx < step()) setStep(idx);
                        }}
                    />

                    {/* ─── STEP 0: Company Info ─── */}
                    <Show when={step() === 0}>
                        <FormSubmissionContext.Provider value={stepSubmitted}>
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    setStepSubmitted(true);
                                    form.handleSubmit();
                                }}
                                class="flex flex-col gap-4"
                                novalidate
                            >
                                <CompanyFields
                                    form={form}
                                    stepSubmitted={stepSubmitted}
                                />

                                <div class="flex items-center justify-end gap-3 mt-4 pt-4 border-t border-border">
                                    <Button
                                        variant="outline"
                                        type="button"
                                        onClick={() => navigate({ to: '/dashboard' })}
                                    >
                                        Cancelar
                                    </Button>
                                    <form.Subscribe
                                        selector={(s) => ({
                                            isSubmitting: s.isSubmitting,
                                            isValidating: s.isValidating,
                                            canSubmit: s.canSubmit,
                                        })}
                                        children={(s) => (
                                            <Button
                                                type="submit"
                                                disabled={!s().canSubmit || s().isSubmitting}
                                                loading={s().isSubmitting || s().isValidating}
                                                loadingText="Validando…"
                                            >
                                                Continuar
                                            </Button>
                                        )}
                                    />
                                </div>
                            </form>
                        </FormSubmissionContext.Provider>
                    </Show>

                    {/* ─── STEP 1: Plan Selection ─── */}
                    <Show when={step() === 1}>
                        <div class="space-y-5">
                            <PlanSelector
                                selectedPlanId={selectedPlanId()}
                                onPlanChange={setSelectedPlanId}
                            />

                            <div class="flex items-center justify-between gap-3 pt-4 border-t border-border">
                                <Button
                                    variant="outline"
                                    type="button"
                                    onClick={() => setStep(0)}
                                >
                                    Atrás
                                </Button>
                                <Button
                                    type="button"
                                    onClick={() => setStep(2)}
                                >
                                    Continuar
                                </Button>
                            </div>
                        </div>
                    </Show>

                    {/* ─── STEP 2: Confirmation & Creation ─── */}
                    <Show when={step() === 2}>
                        <div class="space-y-4">
                            <CompanySummaryCard
                                data={form.state.values}
                                onEditCompany={() => setStep(0)}
                                plan={{
                                    ...resolvePlanSummary(selectedPlanId()),
                                    onEdit: () => setStep(1),
                                }}
                            />

                            {/* Cloudflare Turnstile */}
                            <Turnstile
                                action="tenant_onboarding"
                                ref={(handle) => { turnstileRef = handle; }}
                            />

                            <div class="flex items-center justify-between gap-3 pt-4 border-t border-border mt-4">
                                <Button
                                    variant="outline"
                                    type="button"
                                    onClick={() => setStep(1)}
                                    disabled={submitting()}
                                >
                                    Atrás
                                </Button>
                                <Button
                                    disabled={submitting()}
                                    loading={submitting()}
                                    loadingText="Creando empresa…"
                                    onClick={handleCreateCompany}
                                >
                                    Crear y activar empresa
                                </Button>
                            </div>
                        </div>
                    </Show>
                </div>
            </div>

            <MfaStepUpDialog
                open={mfaModalOpen()}
                title="Confirma tu identidad (2FA)"
                description="Para crear una nueva empresa en tu cuenta con 2FA activado, ingresa el código de 6 dígitos de tu aplicación de autenticación."
                onClose={() => setMfaModalOpen(false)}
                onVerified={() => {
                    void handleCreateCompany();
                }}
            />
        </ScrollArea>
    );
};

export default CreateCompany;
