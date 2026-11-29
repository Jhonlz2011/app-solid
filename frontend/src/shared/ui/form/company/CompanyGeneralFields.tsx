import { Component, Show, createSignal, type Accessor } from 'solid-js';
import { safeParse } from 'valibot';
import TextField, { FieldLabel } from '@form/TextField';
import { Select, SelectTrigger, SelectValue, SelectContent, SelectItem } from '@form/Select';
import { businessTypeSelectOptions, type SelectOption } from '@shared/constants/entity-labels';
import { hasFieldError, getFieldError, type AnyFormApi } from '@shared/ui/form/form.types';
import { createSlugAvailabilityValidator, createRucAvailabilityValidator } from '@shared/ui/form/validators/availability.validators';
import { SlugFormatSchema, RucFormatSchema, suggestTenantSlug } from '@app/schema/frontend';
import type { TenantRucLookupResponseType } from '@app/schema/dto';

export interface CompanyGeneralFieldsProps {
    form: AnyFormApi;
    stepSubmitted?: Accessor<boolean>;
    showSlug?: boolean;
    showContact?: boolean;
    checkSlugAvailability?: boolean;
    checkRucAvailability?: boolean;
    enableSriLookup?: boolean;
    isMatrizRequired?: boolean;
}

export const CompanyGeneralFields: Component<CompanyGeneralFieldsProps> = (props) => {
    const [slugManuallyEdited, setSlugManuallyEdited] = createSignal(false);
    const [sriMatchInfo, setSriMatchInfo] = createSignal<{ active: boolean; city: string | null } | null>(null);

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
                    void props.form.validateField('slug', 'change');
                }
            }
        }
    };

    const maybeSuggestSlugFromName = (rawName: string) => {
        if (!props.showSlug || slugManuallyEdited()) return;
        const currentSlug = String(props.form.getFieldValue('slug') || '').trim();
        if (currentSlug) return;
        const candidate = suggestTenantSlug(rawName);
        if (candidate) {
            props.form.setFieldValue('slug', candidate);
            void props.form.validateField('slug', 'change');
        }
    };

    return (
        <div class="flex flex-col gap-4">
            {/* ─── Fila: RUC + Tipo de Negocio (RUC primero para disparar autocompletado SRI) ─── */}
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4 items-start">
                {/* RUC */}
                <props.form.Field
                    name="ruc"
                    asyncDebounceMs={350}
                    validators={{
                        onChangeAsync: props.checkRucAvailability
                            ? createRucAvailabilityValidator(
                                props.enableSriLookup
                                    ? { onSriMatch: (sri) => handleSriAutoFill(sri) }
                                    : undefined,
                            )
                            : undefined,
                    }}
                    children={(f: any) => {
                        const rucVal = () => String(f().state.value || '').trim();
                        const isFormatValid = () => safeParse(RucFormatSchema, rucVal()).success;
                        const isAvailableOk = () =>
                            Boolean(props.checkRucAvailability) &&
                            isFormatValid() &&
                            !f().state.meta.isValidating &&
                            f().state.meta.errors.length === 0;

                        return (
                            <TextField.Root field={f}>
                                <TextField.Label
                                    badge={
                                        <Show
                                            when={f().state.meta.isValidating}
                                            fallback={
                                                <Show when={isAvailableOk()}>
                                                    <span class="text-[11px] font-semibold text-success">✓ Disponible</span>
                                                </Show>
                                            }
                                        >
                                            <span class="text-[11px] text-muted">Verificando…</span>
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
                                    }}
                                />
                                <TextField.ErrorMessage />
                                <Show when={sriMatchInfo()}>
                                    {(info) => (
                                        <div class="flex flex-wrap items-center gap-1.5 mt-1 ml-1">
                                            <span class="text-[11px] font-medium text-success">
                                                ✓ Datos autocompletados del SRI
                                            </span>
                                            <Show when={!info().active}>
                                                <span class="text-[11px] font-medium text-warning">
                                                    (Estado inactivo/suspendido en SRI)
                                                </span>
                                            </Show>
                                        </div>
                                    )}
                                </Show>
                            </TextField.Root>
                        );
                    }}
                />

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
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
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
                <props.form.Field
                    name="slug"
                    asyncDebounceMs={350}
                    validators={{
                        onChangeAsync: (props.checkSlugAvailability ?? true)
                            ? createSlugAvailabilityValidator()
                            : undefined,
                    }}
                    children={(f: any) => {
                        const slugVal = () => String(f().state.value || '').trim();
                        const isFormatValid = () => safeParse(SlugFormatSchema, slugVal()).success;
                        const isAvailableOk = () =>
                            isFormatValid() &&
                            !f().state.meta.isValidating &&
                            f().state.meta.errors.length === 0;

                        return (
                            <TextField.Root field={f}>
                                <TextField.Label
                                    badge={
                                        <Show
                                            when={f().state.meta.isValidating}
                                            fallback={
                                                <Show when={isAvailableOk()}>
                                                    <span class="text-[11px] font-semibold text-success">✓ Disponible</span>
                                                </Show>
                                            }
                                        >
                                            <span class="text-[11px] text-muted">Verificando…</span>
                                        </Show>
                                    }
                                >
                                    Subdominio de acceso *
                                </TextField.Label>
                                <TextField.Input
                                    type="text"
                                    placeholder="mi-empresa"
                                    onInput={(e) => {
                                        setSlugManuallyEdited(true);
                                        const raw = e.currentTarget.value;
                                        const v = raw.toLowerCase().replace(/[^a-z0-9-]/g, '');
                                        if (v !== raw) {
                                            e.currentTarget.value = v;
                                            f().handleChange(v);
                                        }
                                    }}
                                />
                                <div class="flex items-center justify-between gap-2 mt-1 ml-1">
                                    <span class="text-[11px] text-muted font-mono truncate">
                                        https://<strong class="text-heading">{slugVal() || 'mi-empresa'}</strong>.zelys.app
                                    </span>
                                </div>
                                <TextField.ErrorMessage />
                            </TextField.Root>
                        );
                    }}
                />
            </Show>

            {/* ─── Fila Opcional: Teléfono + Email (Para Perfil en Configuración) ─── */}
            <Show when={props.showContact}>
                <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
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
