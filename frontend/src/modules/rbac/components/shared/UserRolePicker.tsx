import { Component, For, Show, createMemo, createSignal } from 'solid-js';
import type { RoleType } from '@app/schema/dto';
import { getRoleDisplayLabel } from '@app/schema/utils';
import Checkbox from '@form/Checkbox';
import { Badge, RoleBadge } from '@display/Badge';
import { EmptyState } from '@display/EmptyState';
import { SkeletonLoader } from '@display/SkeletonLoader';
import { FieldLabel } from '@form/TextField';
import { SearchInput } from '@form/SearchInput';
import Tooltip from '@overlay/Tooltip';
import { cn } from '@shared/lib/utils';
import { useAuth } from '@modules/auth/store/auth.store';
import { isAccountantRole, isSuperadminRole } from '../../utils/rbac.helpers';
import LinkButton from '@form/LinkButton';
import { PlusIcon } from '@icons/PlusIcon';
import { LockIcon } from '@icons/LockIcon';
import { SearchXIcon } from '@icons/SearchXIcon';

export interface UserRolePickerProps {
    roles: RoleType[];
    rolesLoading?: boolean;
    selectedRoleIds: number[];
    onChange: (roleIds: number[]) => void;
    disabled?: boolean;
    showSearch?: boolean;
    /** Shows inline "Gratis" badge on Contador Externo when the tenant's complimentary slot is open */
    freeAccountantAvailable?: boolean;
}

export const UserRolePicker: Component<UserRolePickerProps> = (props) => {
    const auth = useAuth();
    const [searchQuery, setSearchQuery] = createSignal('');

    const isUserSuperadmin = createMemo(() => {
        const superRole = props.roles?.find((r) => isSuperadminRole(r.name));
        return superRole ? (props.selectedRoleIds?.includes(superRole.id) ?? false) : false;
    });

    const accountantRoleId = createMemo(() =>
        props.roles?.find((r) => isAccountantRole(r.name))?.id,
    );

    const qualifiesForFreeAccountant = createMemo(() => {
        const accId = accountantRoleId();
        const ids = props.selectedRoleIds ?? [];
        return Boolean(props.freeAccountantAvailable && accId !== undefined && ids.length === 1 && ids[0] === accId);
    });

    const baseRoles = createMemo(() => {
        return (props.roles ?? []).filter((r) => !isSuperadminRole(r.name) || isUserSuperadmin());
    });

    const visibleRoles = createMemo(() => {
        const query = searchQuery().trim().toLowerCase();
        if (!query) return baseRoles();
        return baseRoles().filter(
            (r) =>
                r.name.toLowerCase().includes(query) ||
                getRoleDisplayLabel(r.name).toLowerCase().includes(query) ||
                (r.description && r.description.toLowerCase().includes(query))
        );
    });

    const toggleRole = (roleId: number) => {
        const current = props.selectedRoleIds ?? [];
        if (current.includes(roleId)) {
            props.onChange(current.filter((id) => id !== roleId));
        } else {
            props.onChange([...current, roleId]);
        }
    };

    const selectedCount = () => props.selectedRoleIds?.length ?? 0;

    return (
        <div class="space-y-2.5">
            <div class="flex items-center justify-between gap-2">
                <FieldLabel>Roles asignados *</FieldLabel>
                <div class="flex items-center gap-2">
                    <Show when={qualifiesForFreeAccountant()}>
                        <Badge size="sm" variant="success">Sin consumo de licencia</Badge>
                    </Show>
                    <Show when={selectedCount() > 0 && !qualifiesForFreeAccountant()}>
                        <span class="text-xs text-muted tabular-nums">
                            {selectedCount()} seleccionado{selectedCount() === 1 ? '' : 's'}
                        </span>
                    </Show>
                    <Show when={auth.canAdd('roles')}>
                        <LinkButton
                            to="role/new"
                            preload="intent"
                            variant="ghost"
                            size="sm"
                            flat
                            class="h-7 px-2 text-xs text-primary hover:bg-primary/10 gap-1 font-medium"
                            icon={<PlusIcon class="size-3.5" />}
                        >
                            Nuevo
                        </LinkButton>
                    </Show>
                </div>
            </div>

            <Show
                when={!props.rolesLoading}
                fallback={
                    <div class="space-y-2">
                        <SkeletonLoader type="text" count={3} />
                    </div>
                }
            >
                <Show when={(props.showSearch !== false && baseRoles().length > 3) || searchQuery()}>
                    <SearchInput
                        value={searchQuery()}
                        onSearch={setSearchQuery}
                        placeholder="Buscar roles..."
                        class="w-full"
                    />
                </Show>

                <Show
                    when={visibleRoles().length > 0}
                    fallback={
                        <Show
                            when={searchQuery()}
                            fallback={<p class="text-sm text-muted">No hay roles disponibles</p>}
                        >
                            <EmptyState
                                icon={<SearchXIcon class="size-7 text-muted/40" />}
                                message={`Sin coincidencias para "${searchQuery()}"`}
                            />
                        </Show>
                    }
                >
                    <div class="space-y-1.5">
                        <For each={visibleRoles()}>
                            {(role) => {
                                const isChecked = () => props.selectedRoleIds?.includes(role.id) ?? false;
                                const isSuper = () => isSuperadminRole(role.name);
                                const isLocked = () => isSuper() && isChecked();
                                const isInteractive = () => !props.disabled && !isLocked();
                                const showFreeBadge = () => Boolean(props.freeAccountantAvailable && isAccountantRole(role.name));
                                const permCount = () => role.permissionCount ?? 0;

                                return (
                                    <button
                                        type="button"
                                        role="checkbox"
                                        aria-checked={isChecked()}
                                        aria-disabled={!isInteractive()}
                                        disabled={!isInteractive()}
                                        onClick={() => isInteractive() && toggleRole(role.id)}
                                        class={cn(
                                            'w-full flex items-center gap-3 p-2.5 rounded-xl border text-left transition-colors select-none',
                                            isLocked()
                                                ? 'cursor-not-allowed border-border/50 bg-surface/30 opacity-80'
                                                : isChecked()
                                                    ? 'cursor-pointer border-primary/35 bg-primary/6 hover:bg-primary/10'
                                                    : 'cursor-pointer border-border/40 bg-card hover:bg-surface/50 hover:border-border',
                                        )}
                                    >
                                        <Checkbox
                                            name="roleIds"
                                            value={String(role.id)}
                                            checked={isChecked()}
                                            disabled={!isInteractive()}
                                            class="pointer-events-none shrink-0"
                                            tabIndex={-1}
                                        />
                                        <div class="flex-1 min-w-0">
                                            <div class="flex items-center gap-1.5 flex-wrap">
                                                <RoleBadge name={role.name} />
                                                <Show when={isLocked()}>
                                                    <Tooltip content="Rol propietario del sistema (no removible)">
                                                        <LockIcon class="size-3.5 text-muted shrink-0" />
                                                    </Tooltip>
                                                </Show>
                                                <Show when={showFreeBadge()}>
                                                    <Tooltip content="Licencia de cortesía incluida en tu plan si es su único rol">
                                                        <Badge size="sm" variant="success">Gratis</Badge>
                                                    </Tooltip>
                                                </Show>
                                            </div>
                                            <Show when={role.description}>
                                                <p class="text-xs text-muted mt-0.5 truncate">{role.description}</p>
                                            </Show>
                                        </div>
                                        <span class="text-[11px] text-muted tabular-nums shrink-0">
                                            {permCount()} {permCount() === 1 ? 'permiso' : 'permisos'}
                                        </span>
                                    </button>
                                );
                            }}
                        </For>
                    </div>
                </Show>
            </Show>
        </div>
    );
};

export default UserRolePicker;
