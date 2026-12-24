import { Component, Show, createSignal, createEffect, createMemo, on } from 'solid-js';
import { createForm } from '@tanstack/solid-form';
import { useParams } from '@tanstack/solid-router';
import { toast } from 'solid-sonner';
import { FormDialog } from '@/shared/ui/overlay/FormDialog';
import Tooltip from '@overlay/Tooltip';
import { useSheetNavigation } from '@shared/hooks/useSheetNavigation';
import { TextField, FieldLabel } from '@form/TextField';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@form/Select';
import { FormSubmissionContext } from '@shared/ui/form/form.types';
import { handleFormApiErrors } from '@shared/utils/form.utils';
import { ApiError } from '@shared/utils/api-errors';
import { PermissionMatrix } from './PermissionMatrix';
import { RoleBadge } from '@display/Badge';
import { ErrorState } from '@display/ErrorState';
import { RoleCreateSchema } from '@app/schema/frontend';
import { SYSTEM_ROLES, type PermissionSlug } from '@app/schema/enums';
import { getRoleDisplayLabel } from '@app/schema/utils';
import { useAuth } from '@modules/auth/store/auth.store';
import { getRolePolicy } from '../utils/rbac.helpers';
import {
    useRole, useRolePermissions, usePermissions, useRoles,
} from '../data/users.queries';
import {
    useCreateRole, useUpdateRole, useUpdateRolePermissions,
} from '../data/users.mutations';
import { usersApi } from '../data/users.api';
import { LockIcon } from '@icons/LockIcon';
import { CopyIcon } from '@icons/CopyIcon';

// =============================================================================
// Types & Helpers
// =============================================================================

export interface RoleFormDialogProps {
    /** 'create' | 'edit' | 'permissions' */
    mode?: 'create' | 'edit' | 'permissions';
    /** Required when mode='edit' or 'permissions' */
    roleId?: number;
    isOpen?: boolean;
    onClose?: () => void;
}

/** Canonical deduplicated + sorted list so TanStack Form `isDefaultValue` detects real diffs accurately */
function canonicalSlugs(slugs: readonly string[]): PermissionSlug[] {
    return Array.from(new Set(slugs)).sort() as PermissionSlug[];
}

// =============================================================================
// Component
// =============================================================================

export const RoleFormDialog: Component<RoleFormDialogProps> = (props) => {
    const params = useParams({ strict: false }) as () => { roleId?: string };
    const { close } = useSheetNavigation(props);
    const auth = useAuth();

    const resolvedRoleId = () => props.roleId ?? (params()?.roleId ? Number(params().roleId) : undefined);
    const resolvedMode = () => props.mode ?? (params()?.roleId ? 'edit' : 'create');

    // ── Queries (conditional) ────────────────────────────────────────────────
    const isEdit = () => resolvedMode() === 'edit' || resolvedMode() === 'permissions';
    const isPermissionsOnly = () => resolvedMode() === 'permissions';
    const roleQuery = useRole(() => (isEdit() ? resolvedRoleId() ?? null : null));
    const rolePermsQuery = useRolePermissions(() => (isEdit() ? resolvedRoleId() ?? null : null));
    const allPermsQuery = usePermissions();
    // Only needed for the "copy template from role" selector in create mode
    const rolesQuery = useRoles(() => !isEdit());

    // ── Mutations ────────────────────────────────────────────────────────────
    const createMutation = useCreateRole();
    const updateRoleMutation = useUpdateRole();
    const updatePermsMutation = useUpdateRolePermissions();

    // ── Template copy & submit attempt state ─────────────────────────────────
    const [hasAttemptedSubmit, setHasAttemptedSubmit] = createSignal(false);
    const [copyingFromId, setCopyingFromId] = createSignal<string>('');
    const [isCopyingTemplate, setIsCopyingTemplate] = createSignal(false);

    // ── Derived mutability rules (Suspense-safe read + centralized policy) ───
    const roleData = () => (!roleQuery.isPending ? roleQuery.data : undefined);
    const policy = createMemo(() => getRolePolicy(roleData(), auth, isEdit()));
    const isSuperadminRole = () => policy().isSuperadmin;
    const isAccountantRole = () => policy().isAccountant;
    const isSystem = () => policy().isSystem;
    const isCallerSuperadmin = () => policy().isCallerSuperadmin;
    const isReadOnly = () => policy().isReadOnly;
    const isNameLocked = () => policy().isNameLocked;
    const blockedActions = () => policy().blockedActions;

    // ── TanStack Form (single source of truth: metadata + permissionSlugs) ───
    const form = createForm(() => ({
        defaultValues: {
            name: '',
            description: '',
            permissionSlugs: [] as PermissionSlug[],
        },
        validators: {
            onChange: ({ value }) => {
                if (isPermissionsOnly()) return undefined;
                const result = RoleCreateSchema['~standard'].validate({
                    name: value.name,
                    description: value.description || null,
                });
                if (result instanceof Promise) return undefined;
                if (result.issues) {
                    const fields: Record<string, string> = {};
                    for (const issue of result.issues) {
                        const key = issue.path?.[0];
                        const fieldName = typeof key === 'object' && key !== null && 'key' in key
                            ? String((key as { key: unknown }).key)
                            : String(key ?? '');
                        if (fieldName && !fields[fieldName]) fields[fieldName] = issue.message;
                    }
                    return { fields };
                }
                return undefined;
            },
        },
        onSubmit: async ({ value }) => {
            if (isReadOnly()) return;
            const name = value.name.trim();
            const description = value.description.trim() || undefined;
            const targetRoleId = resolvedRoleId();
            const permissionSlugs = value.permissionSlugs;

            try {
                if (isPermissionsOnly() && targetRoleId) {
                    await updatePermsMutation.mutateAsync({
                        roleId: targetRoleId,
                        permissionSlugs,
                    });
                    toast.success('Permisos actualizados correctamente');
                } else if (isEdit() && targetRoleId) {
                    // Single atomic backend transaction (role metadata + permissions)
                    await updateRoleMutation.mutateAsync({
                        id: targetRoleId,
                        name: isNameLocked() ? (roleData()?.name ?? name) : name,
                        description,
                        permissionSlugs,
                    });
                    toast.success('Rol actualizado correctamente');
                } else {
                    // Single atomic backend transaction (create role + permissions)
                    await createMutation.mutateAsync({
                        name,
                        description,
                        permissionSlugs,
                    });
                    toast.success(`Rol "${name}" creado correctamente`);
                }
                close();
            } catch (err) {
                handleFormApiErrors(form, err, 'Error al guardar el rol', 'role-form-dialog');
            }
        },
    }));

    // Fine-grained TanStack Form store subscriptions (standard pattern)
    const selectedPermSlugs = form.useStore((s) => s.values.permissionSlugs);
    const formStatus = form.useStore((s) => ({
        canSubmit: s.canSubmit,
        isDefaultValue: s.isDefaultValue,
        isValidating: s.isValidating,
    }));

    // Sync initial baseline from server once role + rolePermissions are loaded
    createEffect(on(
        () => [
            props.isOpen ?? true,
            resolvedRoleId(),
            roleData(),
            !rolePermsQuery.isPending ? rolePermsQuery.data : undefined,
        ] as const,
        ([open, _id, data, perms]) => {
            if (!open) return;
            if (isEdit() && data && perms) {
                form.reset({
                    name: data.name ?? '',
                    description: data.description ?? '',
                    permissionSlugs: canonicalSlugs(perms.map((p) => p.slug)),
                });
            } else if (!isEdit()) {
                form.reset({ name: '', description: '', permissionSlugs: [] });
            }
        }
    ));

    // Reset transient UI state when dialog opens in create mode
    createEffect(on(
        () => props.isOpen,
        (open) => {
            if (open && !isEdit()) {
                setCopyingFromId('');
                setHasAttemptedSubmit(false);
                form.reset({ name: '', description: '', permissionSlugs: [] });
            }
        }
    ));

    // ── Derived UI state ─────────────────────────────────────────────────────
    const selectedSet = createMemo(() => new Set<string>(selectedPermSlugs()));
    const isPending = () =>
        createMutation.isPending || updateRoleMutation.isPending || updatePermsMutation.isPending;

    const title = () => {
        if (resolvedMode() === 'create') return 'Nuevo Rol';
        if (isPermissionsOnly()) return 'Permisos del Rol';
        return isSystem() ? 'Configurar Rol del Sistema' : 'Editar Rol';
    };

    const subtitle = () => {
        if (isEdit() && roleData()) return roleData()!.description ?? undefined;
        if (isPermissionsOnly()) return 'Consulta y gestiona los permisos asignados a este rol.';
        return 'Define el nombre, propósito y permisos exactos de acceso.';
    };

    const submitLabel = () => {
        if (resolvedMode() === 'create') return 'Crear Rol';
        if (isPermissionsOnly()) return 'Guardar Permisos';
        return 'Guardar Cambios';
    };

    const loadErrorInfo = () => {
        if (isEdit() && roleQuery.isError) return { source: 'role', error: roleQuery.error };
        if (isEdit() && rolePermsQuery.isError) return { source: 'rolePermissions', error: rolePermsQuery.error };
        if (allPermsQuery.isError) return { source: 'permissions', error: allPermsQuery.error };
        return null;
    };

    const loadError = () => loadErrorInfo()?.error ?? null;

    const loadErrorDescription = () => {
        const info = loadErrorInfo();
        if (!info) return 'Ocurrió un error al consultar el servidor.';
        const baseMessage = info.error instanceof Error
            ? info.error.message
            : 'Ocurrió un error al consultar el servidor.';
        const code = info.error instanceof ApiError ? info.error.code : undefined;
        const meta = code ? `${info.source} · ${code}` : info.source;
        return `${baseMessage} (${meta})`;
    };

    createEffect(() => {
        const info = loadErrorInfo();
        if (info) {
            console.error(`[RoleFormDialog] Query "${info.source}" failed (roleId=${resolvedRoleId()}):`, info.error);
        }
    });

    const handleRetryLoad = () => {
        if (isEdit()) {
            void roleQuery.refetch();
            void rolePermsQuery.refetch();
        }
        void allPermsQuery.refetch();
    };

    const isReady = () => !isEdit() || (Boolean(roleData()) && !rolePermsQuery.isPending && !allPermsQuery.isPending);

    const isSubmitDisabled = () => {
        if (isPending() || isReadOnly() || !isReady() || formStatus().isValidating) return true;
        if (isEdit()) {
            return formStatus().isDefaultValue || !formStatus().canSubmit;
        }
        return false;
    };

    const allowedPermsMap = createMemo(() => {
        const map = new Map<string, { slug: string; planAllowed?: boolean }>();
        const all = !allPermsQuery.isPending ? (allPermsQuery.data?.all ?? []) : [];
        for (const perm of all) {
            if (perm.planAllowed !== false) {
                map.set(perm.slug, perm);
            }
        }
        return map;
    });

    const templateRoles = createMemo(() =>
        ((!rolesQuery.isPending ? rolesQuery.data : undefined) ?? []).filter(r => r.name !== SYSTEM_ROLES.SUPERADMIN)
    );

    interface TemplateOption {
        value: string;
        label: string;
        count?: number;
    }

    const templateOptions = createMemo<TemplateOption[]>(() => [
        { value: '', label: 'Empezar en blanco' },
        ...templateRoles().map((role) => ({
            value: String(role.id),
            label: getRoleDisplayLabel(role.name),
            count: role.permissionCount ?? 0,
        })),
    ]);

    const selectedTemplateOption = createMemo(
        () => templateOptions().find((opt) => opt.value === copyingFromId()) ?? templateOptions()[0],
    );

    // Compact lock indicator tooltip (replaces full-width warning banners)
    const lockTooltip = createMemo(() => {
        if (isSuperadminRole()) {
            return 'Rol propietario del sistema — solo lectura';
        }
        if (isSystem() && !isCallerSuperadmin()) {
            return 'Rol protegido del sistema — solo el Super Administrador puede editar sus permisos';
        }
        if (isSystem() && isCallerSuperadmin()) {
            return isAccountantRole()
                ? 'Rol del sistema: nombre bloqueado y acciones destructivas restringidas'
                : 'Rol del sistema: nombre bloqueado; puedes ajustar sus permisos';
        }
        return null;
    });

    // ── Handlers ─────────────────────────────────────────────────────────────
    const isBlockedSlug = (slug: string) => {
        const action = slug.split('.')[1] ?? '';
        return blockedActions().includes(action);
    };

    const setPermissions = (slugs: readonly string[]) => {
        form.setFieldValue('permissionSlugs', canonicalSlugs(slugs));
    };

    const handleToggle = (slug: string) => {
        if (isReadOnly() || isBlockedSlug(slug)) return;
        if (allowedPermsMap().size > 0 && !allowedPermsMap().has(slug)) return;
        const current = selectedPermSlugs();
        const next = current.includes(slug as PermissionSlug)
            ? current.filter((s) => s !== slug)
            : [...current, slug];
        setPermissions(next);
    };

    const handleModuleToggle = (prefix: string, selected: boolean) => {
        if (isReadOnly()) return;
        const perms = (!allPermsQuery.isPending ? allPermsQuery.data?.all : undefined) ?? [];
        const moduleSlugs = perms
            .filter(p => p.slug.startsWith(prefix + '.') && p.planAllowed !== false && !isBlockedSlug(p.slug))
            .map(p => p.slug);
        const set = new Set<string>(selectedPermSlugs());
        moduleSlugs.forEach(slug => (selected ? set.add(slug) : set.delete(slug)));
        setPermissions(Array.from(set));
    };

    const handleBulkSelect = (slugs: string[]) => {
        if (isReadOnly()) return;
        setPermissions(slugs.filter(s => !isBlockedSlug(s)));
    };

    const handleCopyFromRole = async (sourceRoleIdStr: string) => {
        setCopyingFromId(sourceRoleIdStr);
        const sourceId = Number(sourceRoleIdStr);
        if (!sourceId || Number.isNaN(sourceId)) return;

        setIsCopyingTemplate(true);
        try {
            const perms = await usersApi.getRolePermissions(sourceId);
            const all = (!allPermsQuery.isPending ? allPermsQuery.data?.all : undefined) ?? [];
            const allowedSet = new Set(
                all.filter(p => p.planAllowed !== false).map(p => p.slug)
            );
            const slugs = perms
                .map(p => p.slug)
                .filter(slug => allowedSet.size === 0 || allowedSet.has(slug));
            setPermissions(slugs);
            const sourceRole = templateRoles().find(r => r.id === sourceId);
            toast.success(`Se copiaron ${slugs.length} permisos desde "${getRoleDisplayLabel(sourceRole?.name ?? '')}"`);
        } catch (err: any) {
            toast.error(err?.message || 'No se pudieron cargar los permisos del rol seleccionado');
        } finally {
            setIsCopyingTemplate(false);
        }
    };

    const handleSubmit = (e: Event) => {
        e.preventDefault();
        e.stopPropagation();
        if (isReadOnly()) return;
        setHasAttemptedSubmit(true);
        form.handleSubmit();
    };

    // ── Render ────────────────────────────────────────────────────────────────
    return (
        <FormSubmissionContext.Provider value={hasAttemptedSubmit}>
            <FormDialog
                isOpen={props.isOpen ?? true}
                onClose={close}
                title={title()}
                subtitle={subtitle()}
                titleExtra={
                    <Show when={isEdit() && roleData()}>
                        <div class="flex items-center gap-1.5">
                            <RoleBadge name={roleData()!.name} />
                            <Show when={lockTooltip()}>
                                {(tip) => (
                                    <Tooltip content={tip()} placement="bottom">
                                        <span class="inline-flex items-center justify-center size-6 rounded-lg bg-surface border border-border/70 text-muted">
                                            <LockIcon class="size-3.5" />
                                        </span>
                                    </Tooltip>
                                )}
                            </Show>
                        </div>
                    </Show>
                }
                onSubmit={handleSubmit}
                submitLabel={submitLabel()}
                submitDisabled={isSubmitDisabled()}
                isLoading={isPending()}
                maxWidth="xl"
                hideFooter={isReadOnly() || Boolean(loadError())}
            >
                <Show
                    when={!loadError()}
                    fallback={
                        <ErrorState
                            title="No se pudieron cargar los datos del rol"
                            description={loadErrorDescription()}
                            onRetry={handleRetryLoad}
                            retryLabel="Reintentar"
                            class="py-8"
                        />
                    }
                >
                <Show
                    when={isReady()}
                    fallback={
                        <div class="space-y-4">
                            <div class="h-10 bg-surface rounded-xl animate-pulse" />
                            <div class="h-10 bg-surface rounded-xl animate-pulse" />
                            <div class="h-40 bg-surface rounded-xl animate-pulse" />
                        </div>
                    }
                >
                    {/* Name + Description — hidden in permissions-only mode */}
                    <Show when={!isPermissionsOnly()}>
                        <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
                            <form.Field name="name">
                                {(field) => (
                                    <TextField.Root
                                        field={field}
                                        disabled={isPending() || isReadOnly() || isNameLocked()}
                                    >
                                        <TextField.Label>Nombre del rol *</TextField.Label>
                                        <TextField.Input
                                            name="name"
                                            placeholder="ej. supervisor_caja, bodeguero"
                                            required
                                        />
                                        <TextField.ErrorMessage />
                                    </TextField.Root>
                                )}
                            </form.Field>

                            <form.Field name="description">
                                {(field) => (
                                    <TextField.Root
                                        field={field}
                                        disabled={isPending() || isReadOnly()}
                                    >
                                        <TextField.Label optional>Descripción</TextField.Label>
                                        <TextField.Input
                                            name="description"
                                            placeholder="Propósito o alcance del rol"
                                        />
                                        <TextField.ErrorMessage />
                                    </TextField.Root>
                                )}
                            </form.Field>
                        </div>
                    </Show>

                    {/* Copy permissions template selector (create mode only — Kobalte Select) */}
                    <Show when={!isEdit() && templateRoles().length > 0}>
                        <div class="flex flex-col sm:flex-row sm:items-center gap-2.5 p-3 rounded-xl border border-border/70 bg-surface/30">
                            <div class="flex items-center gap-2 text-xs text-muted shrink-0">
                                <CopyIcon class="size-4 text-primary" />
                                <span class="font-medium text-text">Plantilla</span>
                            </div>
                            <Select<TemplateOption>
                                value={selectedTemplateOption()}
                                onChange={(opt) => {
                                    const val = opt?.value ?? '';
                                    if (!val) {
                                        setCopyingFromId('');
                                        setPermissions([]);
                                    } else {
                                        void handleCopyFromRole(val);
                                    }
                                }}
                                options={templateOptions()}
                                optionValue="value"
                                optionTextValue="label"
                                disabled={isCopyingTemplate() || isPending()}
                                disallowEmptySelection
                                class="flex-1"
                                itemComponent={(itemProps) => {
                                    const opt = itemProps.item.rawValue;
                                    return (
                                        <SelectItem item={itemProps.item}>
                                            <div class="flex items-center justify-between gap-3 w-full">
                                                <span class="truncate">{opt.label}</span>
                                                <Show when={opt.count !== undefined}>
                                                    <span class="text-[11px] text-muted tabular-nums shrink-0">
                                                        {opt.count} {opt.count === 1 ? 'permiso' : 'permisos'}
                                                    </span>
                                                </Show>
                                            </div>
                                        </SelectItem>
                                    );
                                }}
                            >
                                <SelectTrigger class="h-9 text-xs px-3">
                                    <SelectValue<TemplateOption>>
                                        {(state) => {
                                            const opt = state.selectedOption();
                                            if (!opt) return 'Empezar en blanco';
                                            return (
                                                <span class="flex items-center gap-2 truncate">
                                                    <span class="truncate">{opt.label}</span>
                                                    <Show when={opt.count !== undefined}>
                                                        <span class="text-muted tabular-nums">
                                                            ({opt.count} {opt.count === 1 ? 'permiso' : 'permisos'})
                                                        </span>
                                                    </Show>
                                                </span>
                                            );
                                        }}
                                    </SelectValue>
                                </SelectTrigger>
                                <SelectContent />
                            </Select>
                        </div>
                    </Show>

                    {/* Permissions Matrix */}
                    <div class={isPermissionsOnly() ? '' : 'space-y-2'}>
                        <Show when={!isPermissionsOnly()}>
                            <FieldLabel>Permisos del rol</FieldLabel>
                        </Show>
                        <PermissionMatrix
                            allPermissions={(!allPermsQuery.isPending ? allPermsQuery.data?.all : undefined) ?? []}
                            selectedSlugs={selectedSet()}
                            onToggle={handleToggle}
                            onModuleToggle={handleModuleToggle}
                            onBulkSelect={handleBulkSelect}
                            disabled={isReadOnly() || isPending()}
                            blockedActions={blockedActions()}
                            blockedActionsReason="El rol Contador no permite acciones destructivas (.delete / .destroy)"
                            flushTop={isPermissionsOnly()}
                        />
                    </div>
                </Show>
                </Show>
            </FormDialog>
        </FormSubmissionContext.Provider>
    );
};

export default RoleFormDialog;
