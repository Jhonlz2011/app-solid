import { Component, Show, createSignal, createMemo, createEffect } from 'solid-js';
import { useQueryClient } from '@tanstack/solid-query';
import { toast } from 'solid-sonner';
import { useAuth, actions as authActions } from '@modules/auth/store/auth.store';
import { useTenantSubscription, useUpgradePlan } from '@modules/saas/data/saas.queries';
import { PlanSelector, resolvePlanSummary } from '@modules/auth/components/PlanSelector';
import { MfaStepUpDialog } from '@modules/auth/components/MfaStepUpDialog';
import { safeQueryData } from '@shared/utils/query-data';
import { getFriendlyErrorMessage } from '@shared/utils/api-errors';
import { SAAS_PLAN_IDS, type SaasPlanId } from '@app/schema/enums';
import { Badge } from '@display/Badge';
import Button from '@form/Button';
import { SparklesIcon } from '@icons/SparklesIcon';
import { UsersIcon } from '@icons/UsersIcon';
import { BoxIcon } from '@icons/BoxIcon';
import { WarehouseIcon } from '@icons/WarehouseIcon';
import { DatabaseIcon } from '@icons/DatabaseIcon';
import { ShieldIcon } from '@icons/ShieldIcon';
import { MailIcon } from '@icons/MailIcon';
import { ClockIcon } from '@icons/ClockIcon';
import { AlertTriangleIcon } from '@icons/AlertTriangleIcon';

const SUPPORT_EMAIL = 'soporte@zelys.app';

function formatShortDate(iso?: string | null): string | null {
    if (!iso) return null;
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return null;
    return new Intl.DateTimeFormat('es-EC', {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
    }).format(date);
}

function formatStorage(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB';
    const mb = bytes / (1024 * 1024);
    if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
    return `${(mb / 1024).toFixed(2)} GB`;
}

function isUnlimited(limit: number | null | undefined): boolean {
    return limit === null || limit === undefined || limit < 0 || limit >= 999999;
}

function formatStorageLimit(limitGb: number): string {
    if (isUnlimited(limitGb)) return '∞';
    if (limitGb < 1) return `${Math.round(limitGb * 1024)} MB`;
    return `${Number.isInteger(limitGb) ? limitGb : limitGb.toFixed(1)} GB`;
}

interface QuotaMeterProps {
    label: string;
    icon: Component<{ class?: string }>;
    currentLabel: string;
    limitLabel: string;
    percent: number | null;
    footnote?: string;
}

const QuotaMeter: Component<QuotaMeterProps> = (props) => {
    const Icon = props.icon;
    const barColor = () => {
        if (props.percent === null) return 'bg-success';
        if (props.percent >= 95) return 'bg-danger';
        if (props.percent >= 80) return 'bg-amber-500';
        return 'bg-primary';
    };

    return (
        <div class="rounded-xl border border-border bg-surface/50 p-4 flex flex-col gap-2.5">
            <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2 min-w-0">
                    <span class="size-7 rounded-lg bg-primary/10 text-primary flex items-center justify-center shrink-0">
                        <Icon class="size-3.5" />
                    </span>
                    <span class="text-xs font-semibold text-heading truncate">{props.label}</span>
                </div>
                <span class="text-xs font-bold tabular-nums text-heading shrink-0">
                    {props.currentLabel}{' '}
                    <span class="font-normal text-muted">/ {props.limitLabel}</span>
                </span>
            </div>

            <div class="h-1.5 w-full rounded-full bg-card-alt overflow-hidden">
                <div
                    class={`h-full rounded-full transition-all duration-300 ${barColor()}`}
                    style={{ width: `${props.percent === null ? 100 : Math.min(100, Math.max(0, props.percent))}%`, opacity: props.percent === null ? 0.35 : 1 }}
                />
            </div>

            <Show when={props.footnote}>
                <p class="text-[11px] text-muted leading-snug">{props.footnote}</p>
            </Show>
        </div>
    );
};

const BillingSettings: Component = () => {
    const auth = useAuth();
    const queryClient = useQueryClient();
    const subscriptionQuery = useTenantSubscription();
    const upgradePlan = useUpgradePlan();

    const sub = () => safeQueryData(subscriptionQuery);

    const [selectedPlan, setSelectedPlan] = createSignal<SaasPlanId>('free');
    const [mfaOpen, setMfaOpen] = createSignal(false);
    const [pendingPlanId, setPendingPlanId] = createSignal<SaasPlanId | null>(null);
    const [paymentNotice, setPaymentNotice] = createSignal<string | null>(null);

    // Hydrate selected plan from active subscription once loaded
    createEffect(() => {
        const current = sub();
        if (current && SAAS_PLAN_IDS.includes(current.plan as SaasPlanId)) {
            setSelectedPlan(current.plan as SaasPlanId);
        }
    });

    const isUnlimitedMaster = () => sub()?.plan === 'platform_unlimited';
    const canManageBilling = createMemo(() => {
        if (auth.isAdmin()) return true;
        return Boolean(auth.user()?.permissions?.includes('companies.update'));
    });

    const statusMeta = createMemo(() => {
        const st = sub()?.status ?? 'ACTIVE';
        switch (st) {
            case 'ACTIVE':
                return { label: 'Activo', variant: 'success' as const };
            case 'TRIAL':
                return { label: 'Periodo de prueba', variant: 'info' as const };
            case 'GRACE_PERIOD':
                return { label: 'Periodo de gracia', variant: 'warning' as const };
            case 'PENDING_PAYMENT':
                return { label: 'Pago pendiente', variant: 'warning' as const };
            case 'PAST_DUE':
                return { label: 'Pago vencido', variant: 'danger' as const };
            case 'CANCELLED':
                return { label: 'Cancelada', variant: 'danger' as const };
            default:
                return { label: 'Suspendida', variant: 'danger' as const };
        }
    });

    const periodDateNote = createMemo(() => {
        const current = sub();
        if (!current) return null;
        if (current.status === 'TRIAL') {
            const end = formatShortDate(current.currentPeriodEnd);
            return end ? `Tu prueba gratuita finaliza el ${end}.` : null;
        }
        if (current.status === 'GRACE_PERIOD') {
            const grace = formatShortDate(current.gracePeriodEndsAt);
            return grace ? `Regulariza tu pago antes del ${grace}.` : null;
        }
        const renew = formatShortDate(current.currentPeriodEnd);
        if (renew) return `Próxima renovación: ${renew}.`;
        return current.plan === 'free' ? 'Sin vencimiento ni tarjeta requerida.' : null;
    });

    const hasPlanSelectionChanged = () => {
        const current = sub();
        if (!current) return false;
        return selectedPlan() !== current.plan;
    };

    const executePlanChange = async (targetPlanId: SaasPlanId) => {
        setPaymentNotice(null);
        try {
            await upgradePlan.mutateAsync({ planId: targetPlanId });
            await authActions.refreshSession();
            await queryClient.invalidateQueries();
            const summary = resolvePlanSummary(targetPlanId);
            toast.success('Plan actualizado', {
                description: `Tu espacio de trabajo ahora utiliza el plan ${summary.name}.`,
            });
        } catch (err: any) {
            const code = err?.code || err?.data?.code;
            const status = err?.status || err?.response?.status;
            if (code === 'MFA_STEP_UP_REQUIRED') {
                setPendingPlanId(targetPlanId);
                setMfaOpen(true);
                return;
            }
            if (code === 'PAYMENT_REQUIRED' || status === 402) {
                const summary = resolvePlanSummary(targetPlanId);
                const message = `El cambio al plan ${summary.name} (${summary.priceLabel}) requiere completar la facturación. Contáctanos para activarlo mientras habilitamos el checkout en línea.`;
                setPaymentNotice(message);
                toast.info('Activación asistida requerida', { description: message });
                return;
            }
            toast.error('No se pudo cambiar de plan', {
                description: getFriendlyErrorMessage(err, 'Inténtalo nuevamente en unos momentos.'),
            });
        }
    };

    const supportMailto = (planId?: string) => {
        const currentName = sub()?.planName ?? 'Zelys';
        const targetText = planId && SAAS_PLAN_IDS.includes(planId as SaasPlanId)
            ? `Cambio de ${currentName} a ${resolvePlanSummary(planId as SaasPlanId).name}`
            : `Consulta de suscripción — ${currentName}`;
        return `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(targetText)}`;
    };

    const calcPercent = (used: number, max: number | null | undefined): number | null => {
        if (max === null || max === undefined || isUnlimited(max)) return null;
        if (max <= 0) return 100;
        return Math.round((used / max) * 100);
    };

    return (
        <div class="space-y-6">
            {/* Header */}
            <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-border pb-4">
                <div>
                    <h2 class="text-lg font-bold text-heading">Suscripción y Plan</h2>
                    <p class="text-xs text-muted mt-0.5">
                        Administra tu plan, consumo operativo y límites de tu espacio de trabajo.
                    </p>
                </div>
                <Show when={sub()}>
                    <div class="flex items-center gap-2 shrink-0">
                        <Badge variant={statusMeta().variant}>{statusMeta().label}</Badge>
                        <Show when={isUnlimitedMaster()}>
                            <Badge variant="info">Plan Maestro Ilimitado</Badge>
                        </Show>
                    </div>
                </Show>
            </div>

            {/* Loading Skeleton */}
            <Show when={!subscriptionQuery.isLoading && sub()} fallback={
                <div class="space-y-4">
                    <div class="h-24 rounded-2xl bg-card-alt animate-pulse" />
                    <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                        <div class="h-24 rounded-xl bg-card-alt animate-pulse" />
                        <div class="h-24 rounded-xl bg-card-alt animate-pulse" />
                        <div class="h-24 rounded-xl bg-card-alt animate-pulse" />
                    </div>
                </div>
            }>
                {(current) => (
                    <>
                        {/* Current Plan Summary */}
                        <div class="rounded-2xl border border-border bg-card-alt/40 p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                            <div class="flex items-start gap-3.5 min-w-0">
                                <div class="size-10 rounded-xl bg-primary/12 text-primary flex items-center justify-center shrink-0">
                                    <SparklesIcon class="size-5" />
                                </div>
                                <div class="min-w-0">
                                    <div class="flex flex-wrap items-center gap-2">
                                        <h3 class="text-base font-bold text-heading">{current().planName}</h3>
                                        <span class="text-xs text-muted">
                                            · {current().plan === 'free'
                                                ? 'Gratuito'
                                                : current().plan === 'platform_unlimited'
                                                    ? 'Sin vencimiento'
                                                    : current().planInterval === 'YEARLY'
                                                        ? 'Facturación anual'
                                                        : 'Facturación mensual'}
                                        </span>
                                    </div>
                                    <Show when={periodDateNote()}>
                                        <p class="text-xs text-muted mt-1 flex items-center gap-1.5">
                                            <ClockIcon class="size-3.5 shrink-0" />
                                            <span>{periodDateNote()}</span>
                                        </p>
                                    </Show>
                                </div>
                            </div>

                            <a
                                href={supportMailto()}
                                class="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold border border-border bg-card hover:bg-surface text-heading transition-colors shrink-0"
                            >
                                <MailIcon class="size-3.5" />
                                <span>Soporte de facturación</span>
                            </a>
                        </div>

                        {/* Usage Meters Grid */}
                        <div class="space-y-3">
                            <h3 class="text-sm font-semibold text-heading">Consumo del periodo actual</h3>
                            <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                                <QuotaMeter
                                    label="Licencias de usuario"
                                    icon={UsersIcon}
                                    currentLabel={String(current().users.active)}
                                    limitLabel={isUnlimited(current().users.max) ? '∞' : String(current().users.max)}
                                    percent={calcPercent(current().users.active, current().users.max)}
                                    footnote={
                                        current().users.hasFreeAccountantSeat
                                            ? `Contador externo gratis: ${current().users.accountantAssigned ? 'asignado' : 'disponible'}.`
                                            : undefined
                                    }
                                />

                                <QuotaMeter
                                    label={`Comprobantes SRI (${current().sriDocuments.interval === 'YEARLY' ? 'anual' : 'mensual'})`}
                                    icon={ShieldIcon}
                                    currentLabel={String(current().sriDocuments.monthlyUsed)}
                                    limitLabel={current().sriDocuments.unlimited ? '∞' : String(current().sriDocuments.monthlyLimit)}
                                    percent={current().sriDocuments.unlimited ? null : calcPercent(current().sriDocuments.monthlyUsed, current().sriDocuments.monthlyLimit)}
                                    footnote={
                                        current().sriDocuments.prepaidBalance > 0
                                            ? `Saldo prepago disponible: ${current().sriDocuments.prepaidBalance} comprobante(s).`
                                            : undefined
                                    }
                                />

                                <QuotaMeter
                                    label="Almacenamiento"
                                    icon={DatabaseIcon}
                                    currentLabel={formatStorage(current().storage.usedBytes)}
                                    limitLabel={formatStorageLimit(current().storage.limitGb)}
                                    percent={
                                        isUnlimited(current().storage.limitGb)
                                            ? null
                                            : calcPercent(current().storage.usedBytes, current().storage.limitGb * 1024 * 1024 * 1024)
                                    }
                                />

                                <Show when={current().products}>
                                    {(prod) => (
                                        <QuotaMeter
                                            label="Productos activos"
                                            icon={BoxIcon}
                                            currentLabel={String(prod().active)}
                                            limitLabel={isUnlimited(prod().max) ? '∞' : String(prod().max)}
                                            percent={calcPercent(prod().active, prod().max)}
                                        />
                                    )}
                                </Show>

                                <Show when={current().warehouses}>
                                    {(wh) => (
                                        <QuotaMeter
                                            label="Bodegas activas"
                                            icon={WarehouseIcon}
                                            currentLabel={String(wh().active)}
                                            limitLabel={isUnlimited(wh().max) ? '∞' : String(wh().max)}
                                            percent={calcPercent(wh().active, wh().max)}
                                        />
                                    )}
                                </Show>

                                <QuotaMeter
                                    label="Cajas POS permitidas"
                                    icon={SparklesIcon}
                                    currentLabel={isUnlimited(current().pos.maxRegisters) ? 'Ilimitadas' : String(current().pos.maxRegisters)}
                                    limitLabel={isUnlimited(current().pos.maxRegisters) ? '∞' : 'máx.'}
                                    percent={null}
                                />
                            </div>
                        </div>

                        {/* Payment notice callout */}
                        <Show when={paymentNotice()}>
                            {(notice) => (
                                <div class="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                                    <div class="flex items-start gap-2.5 text-xs text-amber-900 dark:text-amber-200">
                                        <AlertTriangleIcon class="size-4 shrink-0 mt-0.5 text-amber-600 dark:text-amber-400" />
                                        <p class="leading-relaxed">{notice()}</p>
                                    </div>
                                    <a
                                        href={supportMailto(selectedPlan())}
                                        class="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-amber-600 text-white hover:bg-amber-700 transition-colors shrink-0"
                                    >
                                        <MailIcon class="size-3.5" />
                                        <span>Contactar soporte</span>
                                    </a>
                                </div>
                            )}
                        </Show>

                        {/* Plan Change Section */}
                        <Show
                            when={!isUnlimitedMaster()}
                            fallback={
                                <div class="rounded-xl border border-primary/20 bg-primary/5 p-4 text-xs text-heading">
                                    Tu empresa cuenta con el <strong>Plan Maestro Ilimitado</strong> de la plataforma. Todos los módulos y cuotas se encuentran habilitados sin restricciones.
                                </div>
                            }
                        >
                            <Show
                                when={canManageBilling()}
                                fallback={
                                    <div class="rounded-xl border border-border bg-card-alt/30 p-4 text-xs text-muted">
                                        Solo un administrador con permisos de configuración de empresa puede modificar el plan de suscripción.
                                    </div>
                                }
                            >
                                <div class="pt-4 border-t border-border space-y-5">
                                    <PlanSelector
                                        selectedPlanId={selectedPlan()}
                                        onPlanChange={(id) => {
                                            setSelectedPlan(id);
                                            setPaymentNotice(null);
                                        }}
                                        currentPlanId={current().plan}
                                    />

                                    <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-2">
                                        <p class="text-xs text-muted">
                                            {hasPlanSelectionChanged()
                                                ? `Plan seleccionado: ${resolvePlanSummary(selectedPlan()).name} (${resolvePlanSummary(selectedPlan()).priceLabel}).`
                                                : 'Selecciona un plan diferente para cambiar tu suscripción.'}
                                        </p>
                                        <Button
                                            type="button"
                                            loading={upgradePlan.isPending}
                                            loadingText="Actualizando…"
                                            disabled={!hasPlanSelectionChanged() || upgradePlan.isPending}
                                            onClick={() => void executePlanChange(selectedPlan())}
                                        >
                                            Cambiar plan
                                        </Button>
                                    </div>
                                </div>
                            </Show>
                        </Show>
                    </>
                )}
            </Show>

            {/* MFA Step-Up Dialog */}
            <MfaStepUpDialog
                open={mfaOpen()}
                title="Autorizar cambio de plan"
                description="Por seguridad, confirma tu identidad con 2FA antes de modificar la suscripción."
                onClose={() => {
                    setMfaOpen(false);
                    setPendingPlanId(null);
                }}
                onVerified={async () => {
                    const target = pendingPlanId();
                    setPendingPlanId(null);
                    if (target) {
                        await executePlanChange(target);
                    }
                }}
            />
        </div>
    );
};

export default BillingSettings;
