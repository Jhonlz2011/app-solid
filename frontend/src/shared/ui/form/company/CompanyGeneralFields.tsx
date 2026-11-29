import { Component, Show, createSignal, onMount, type Accessor } from 'solid-js';
import TextField, { FieldLabel } from '@form/TextField';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@form/Select';
import { businessTypeSelectOptions, type SelectOption } from '@shared/constants/entity-labels';
import { hasFieldError, getFieldError, type AnyFormApi } from '@shared/ui/form/form.types';
import { createSlugAvailabilityCheck, createRucAvailabilityCheck } from '@shared/ui/form/validators/availability.validators';
import { suggestTenantSlug } from '@app/schema/frontend';
import type { TenantRucLookupResponseType } from '@app/schema/dto';

export interface CompanyAvailabilityHandle {
    ensureChecked: () => Promise<boolean>;
    isChecking: () => boolean;
}

export interface CompanyGeneralFieldsProps {
    form: AnyFormApi;
    stepSubmitted?: Accessor<boolean>;
    showSlug?: boolean;
    showContact?: boolean;
    checkSlugAvailability?: boolean;
    checkRucAvailability?: boolean;
    enableSriLookup?: boolean;
    isMatrizRequired?: boolean;
    availabilityRef?: (handle: CompanyAvailabilityHandle) => void;
}

export const CompanyGeneralFields: Component<CompanyGeneralFieldsProps> = (props) => {
    const [slugManuallyEdited, setSlugManuallyEdited] = createSignal(false);
    const [sriMatchInfo, setSriMatchInfo] = createSignal<{ active: boolean; city: string | null } | null>(null);

    const slugCheck = createSlugAvailabilityCheck({
        enabled: () => Boolean(props.showSlug && (props.checkSlugAvailability ?? true)),
    });

    const handleSriAutoFill = (sri: TenantRucLookupResponseType['sri']) => {
        if (!sri) {
            setSriMatchInfo(null);
            return;
        }

        setSriMatchInfo({ active: sri.isActive, city: sri.city });

        // Auto-fill businessName / tradeName / fiscal regime if untouched or empty
        const currentBiz = String(props.form.getFieldValue('businessName') || '').trim();
        if (!currentBiz && sri.razonSocial) {
            props.form.setFieldValue('businessName', sri.razonSocial);
        }

        const currentTrade = String(props.form.getFieldValue('tradeName') || '').trim();
        if (!currentTrade && sri.nombreComercial) {
            props.form.setFieldValue('tradeName', sri.nombreComercial);
        }

        props.form.setFieldValue('obligadoContabilidad', Boolean(sri.obligadoContabilidad));
        props.form.setFieldValue('taxRegimeType', sri.isRimpe ? 'RIMPE_EMPRENDEDOR' : 'GENERAL');

        // Auto-suggest clean subdomain slug if user hasn't typed one yet
        if (props.showSlug && !slugManuallyEdited()) {
            const currentSlug = String(props.form.getFieldValue('slug') || '').trim();
            if (!currentSlug) {
                const candidate = suggestTenantSlug(sri.nombreComercial || sri.razonSocial);
                if (candidate) {
                    props.form.setFieldValue('slug', candidate);
                    slugCheck.check(candidate);
                }
            }
        }
    };

    const rucCheck = createRucAvailabilityCheck({
        enabled: () => Boolean(props.checkRucAvailability),
        onSriMatch: props.enableSriLookup ? (sri) => handleSriAutoFill(sri) : undefined,
    });

    const maybeSuggestSlugFromName = (rawName: string) => {
        if (!props.showSlug || slugManuallyEdited()) return;
        const currentSlug = String(props.form.getFieldValue('slug') || '').trim();
        if (currentSlug) return;
        const candidate = suggestTenantSlug(rawName);
        if (candidate) {
            props.form.setFieldValue('slug', candidate);
            slugCheck.check(candidate);
        }
    };

    onMount(() => {
        const initRuc = String(props.form.getFieldValue('ruc') || '').trim();
        if (initRuc && props.checkRucAvailability) rucCheck.check(initRuc);

        const initSlug = String(props.form.getFieldValue('slug') || '').trim();
        if (initSlug && props.showSlug && (props.checkSlugAvailability ?? true)) slugCheck.check(initSlug);

        props.availabilityRef?.({
            isChecking: () => rucCheck.isChecking() || slugCheck.isChecking(),
            ensureChecked: async () => {
                const rucVal = String(props.form.getFieldValue('ruc') || '');
                const slugVal = String(props.form.getFieldValue('slug') || '');
                const [rucErr, slugErr] = await Promise.all([
                    rucCheck.ensureChecked(rucVal),
                    slugCheck.ensureChecked(slugVal),
                ]);
                return !rucErr && !slugErr;
            },
        });
    });

    return (
        <div class="flex flex-col gap-y-6">
            {/* ─── Fila: RUC + Tipo de Negocio (RUC primero para disparar autocompletado SRI) ─── */}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 gap-y-6 items-start">
                {/* RUC */}
                <props.form.Field name="ruc">
                    {(f: any) => (
                        <div class="flex flex-col">
                            <TextField.Root
                                field={f}
                                validationState={rucCheck.error() ? 'invalid' : undefined}
                            >
                                <TextField.Label
                                    badge={
                                        <Show when={Boolean(props.checkRucAvailability) && rucCheck.isAvailable()}>
                                            <span class="text-[11px] font-semibold text-success">✓ Disponible</span>
                                        </Show>
                                    }
                                >
                                    RUC (13 dígitos) *
                                </TextField.Label>
                                <TextField.Input
                                    type="text"
                                    inputMode="numeric"
                                    placeholder="1792345678001"
                                    maxLength={13}
                                    loading={rucCheck.isChecking}
                                    onInput={(e) => {
                                        const raw = e.currentTarget.value;
                                        const v = raw.replace(/\D/g, '');
                                        if (v !== raw) {
                                            e.currentTarget.value = v;
                                            f().handleChange(v);
                                        }
                                        if (v.length < 13) {
                                            setSriMatchInfo(null);
                                        }
                                        rucCheck.check(v);
                                    }}
                                />
                                <TextField.ErrorMessage>{rucCheck.error()}</TextField.ErrorMessage>
                            </TextField.Root>
                            <Show when={sriMatchInfo()}>
                                {(info) => (
                                    <div class="flex flex-wrap items-center gap-1.5 pt-5 ml-1">
                                        <span class="text-[11px] font-medium text-success">
                                            ✓ Datos autocompletados del SRI
                                        </span>
                                        <Show when={!info().active}>
                                            <span class="text-[11px] font-medium text-warning">
                                                (Inactivo/suspendido en SRI)
                                            </span>
                                        </Show>
                                    </div>
                                )}
                            </Show>
                        </div>
                    )}
                </props.form.Field>

                {/* Tipo de Negocio */}
                <props.form.Field name="businessType" children={(f: any) => (
                    <div class="flex flex-col gap-1">
                        <FieldLabel>Tipo de negocio *</FieldLabel>
                        <Select
                            value={businessTypeSelectOptions.find((o) => o.value === f().state.value)}
                            onChange={(opt) => opt && f().handleChange(opt.value)}
                            options={businessTypeSelectOptions}
                            optionValue="value"
                            optionTextValue="label"
                            placeholder="Seleccione..."
                            itemComponent={(itemProps) => (
                                <SelectItem item={itemProps.item}>
                                    {itemProps.item.rawValue.label}
                                </SelectItem>
                            )}
                        >
                            <SelectTrigger>
                                <SelectValue<SelectOption>>
                                    {(state) => state.selectedOption()?.label}
                                </SelectValue>
                            </SelectTrigger>
                            <SelectContent />
                        </Select>
                        <Show when={props.stepSubmitted?.() && hasFieldError(f())}>
                            <small class="text-xs text-danger font-medium ml-1">{getFieldError(f())}</small>
                        </Show>
                    </div>
                )} />
            </div>

            {/* ─── Fila: Razón Social + Nombre Comercial ─── */}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 gap-y-6">
                <props.form.Field name="businessName" children={(f: any) => (
                    <TextField.Root field={f}>
                        <TextField.Label>Razón Social *</TextField.Label>
                        <TextField.Input
                            type="text"
                            placeholder="Ej: CORPORACION EJEMPLO CIA. LTDA."
                            onBlur={() => maybeSuggestSlugFromName(String(f().state.value || ''))}
                        />
                        <TextField.ErrorMessage />
                    </TextField.Root>
                )} />

                <props.form.Field name="tradeName" children={(f: any) => (
                    <TextField.Root field={f}>
                        <TextField.Label optional>Nombre Comercial</TextField.Label>
                        <TextField.Input
                            type="text"
                            placeholder="Nombre visible al público"
                            onBlur={() => maybeSuggestSlugFromName(String(f().state.value || ''))}
                        />
                        <TextField.ErrorMessage />
                    </TextField.Root>
                )} />
            </div>

            {/* ─── Fila Opcional: Slug (Subdominio con vista previa en vivo) ─── */}
            <Show when={props.showSlug}>
                <props.form.Field name="slug">
                    {(f: any) => {
                        const slugVal = () => String(f().state.value || '').trim();
                        return (
                            <div class="flex flex-col">
                                <TextField.Root
                                    field={f}
                                    validationState={slugCheck.error() ? 'invalid' : undefined}
                                >
                                    <TextField.Label
                                        badge={
                                            <Show when={slugCheck.isAvailable()}>
                                                <span class="text-[11px] font-semibold text-success">✓ Disponible</span>
                                            </Show>
                                        }
                                    >
                                        Subdominio de acceso *
                                    </TextField.Label>
                                    <TextField.Input
                                        type="text"
                                        placeholder="mi-empresa"
                                        loading={slugCheck.isChecking}
                                        onInput={(e) => {
                                            setSlugManuallyEdited(true);
                                            const raw = e.currentTarget.value;
                                            const v = raw.toLowerCase().replace(/[^a-z0-9-]/g, '');
                                            if (v !== raw) {
                                                e.currentTarget.value = v;
                                                f().handleChange(v);
                                            }
                                            slugCheck.check(v);
                                        }}
                                    />
                                    <TextField.ErrorMessage>{slugCheck.error()}</TextField.ErrorMessage>
                                </TextField.Root>
                                <div class="flex items-center justify-between gap-2 pt-5 ml-1">
                                    <span class="text-[11px] text-muted font-mono truncate">
                                        https://<strong class="text-heading">{slugVal() || 'mi-empresa'}</strong>.zelys.app
                                    </span>
                                </div>
                            </div>
                        );
                    }}
                </props.form.Field>
            </Show>

            {/* ─── Fila Opcional: Teléfono + Email (Para Perfil en Configuración) ─── */}
            <Show when={props.showContact}>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 gap-y-6">
                    <props.form.Field name="phone" children={(f: any) => (
                        <TextField.Root field={f}>
                            <TextField.Label optional>Teléfono de Contacto</TextField.Label>
                            <TextField.Input type="text" placeholder="0987654321" />
                            <TextField.ErrorMessage />
                        </TextField.Root>
                    )} />

                    <props.form.Field name="email" children={(f: any) => (
                        <TextField.Root field={f}>
                            <TextField.Label optional>Correo Electrónico</TextField.Label>
                            <TextField.Input type="text" placeholder="contacto@empresa.com" />
                            <TextField.ErrorMessage />
                        </TextField.Root>
                    )} />
                </div>
            </Show>

            {/* ─── Fila: Dirección Matriz ─── */}
            <props.form.Field name="mainAddress" children={(f: any) => (
                <TextField.Root field={f}>
                    <TextField.Label optional={!props.isMatrizRequired}>Dirección Matriz {props.isMatrizRequired ? '*' : ''}</TextField.Label>
                    <TextField.Input type="text" placeholder="Av. Principal y Calle Secundaria, Edificio / Local" />
                    <TextField.ErrorMessage />
                </TextField.Root>
            )} />
        </div>
    );
};

export default CompanyGeneralFields;
