/**
 * UsersRolesPage — Orchestrator component.
 *
 * All state and logic extracted to useUsersState hook.
 * This component only handles layout and wiring of sub-components.
 */
import { Component, For, Show } from 'solid-js';
import { Outlet } from '@tanstack/solid-router';
import { useUsersState } from '../hooks/useUsersState';
import { useTenantSubscription } from '@modules/saas/data/saas.queries';

// Shared UI
import { DataTable } from '@shared/ui/DataTable';
import { PageHeader } from '@overlay/PageHeader';
import { SearchInput } from '@form/SearchInput';
import { Tabs, TabsList, TabsTrigger } from '@/shared/ui/form/Tabs';
import { DropdownMenu } from '@display/DropdownMenu';
import { DataTableSelectionBar, SelectionBarAction, SelectionBarSeparator } from '@shared/ui/DataTable/DataTableSelectionBar';
import { DataTableColumnVisibility } from '@shared/ui/DataTable/DataTableColumnVisibility';
import LinkButton from '@form/LinkButton';
import ConfirmDialog from '@overlay/ConfirmDialog';
// Feature components
import RoleCard from '../components/RoleCard';
import UserDeleteDialog from '../components/UserDeleteDialog';

// Icons
import { UsersIcon } from '@icons/UsersIcon';
import { IdCardIcon } from '@icons/IdCardIcon';
import { UserKeyIcon } from '@icons/UserKeyIcon';
import { PlusIcon } from '@icons/PlusIcon';
import { BanIcon } from '@icons/BanIcon';
import { CopyIcon } from '@icons/CopyIcon';
import { RotateCcwIcon } from '@icons/RotateCcwIcon';
import { ChevronsUpDownIcon } from '@icons/ChevronsUpDownIcon';

const UNLIMITED_SEAT_THRESHOLD = 999_999;

const UsersRolesPage: Component = () => {
    const state = useUsersState();
    const subscriptionQuery = useTenantSubscription();

    return (
        <div class="h-full flex flex-col bg-linear-to-br from-background via-background to-surface/20">
            {/* Header */}
            <div class="shrink-0 p-3 sm:p-4 space-y-4">
                <PageHeader
                    icon={<UserKeyIcon />}
                    iconBg="linear-gradient(135deg, #6366f1, #9477d6ff)"
                    title="Usuarios y Roles"
                    moduleKey="users_roles"
                    count={state.activeTab() === 'users' ? state.totalUsers() : state.roles().length}
                    info="Gestiona usuarios, roles y permisos de acceso al sistema."
                    actions={
                        <div class="flex items-center gap-3">
                            <Tabs value={state.activeTab()} onChange={state.handleTabChange}>
                                <TabsList class="p-0.5" indicatorClass="inset-y-0.5">
                                    <TabsTrigger value="users">
                                        <UsersIcon class="size-4" />
                                        <span class="hidden @xl:inline">Usuarios</span>
                                    </TabsTrigger>
                                    <TabsTrigger value="roles">
                                        <UserKeyIcon class="size-4" />
                                        <span class="hidden @xl:inline">Roles</span>
                                    </TabsTrigger>
                                </TabsList>
                            </Tabs>

                            <Show when={state.activeTab() === 'users' && state.auth.canAdd('users')}>
                                <LinkButton to="/users/new" search={(prev: any) => ({ ...prev, tab: 'users' })} preload="intent" icon={<PlusIcon />}>
                                    <span class="hidden @md:inline">Nuevo</span>
                                </LinkButton>
                            </Show>
                            <Show when={state.activeTab() === 'roles' && state.auth.canAdd('roles')}>
                                <LinkButton to="/users/role/new" search={(prev: any) => ({ ...prev, tab: 'roles' })} preload="intent" icon={<PlusIcon />}>
                                    <span class="hidden @md:inline">Nuevo </span>
                                </LinkButton>
                            </Show>
                        </div>
                    }
                />

                {/* Toolbar — Users */}
                <Show when={state.activeTab() === 'users'}>
                    <div class="flex flex-wrap items-center gap-2 sm:gap-3">
                        <SearchInput
                            value={state.userSearch()}
                            onSearch={state.handleSearchInput}
                            placeholder="Buscar usuarios..."
                            class="flex-1 min-w-37.5 max-w-md"
                        />
                        <DataTableColumnVisibility table={state.tableInstance()} />

                        <Show when={subscriptionQuery.data}>
                            {(sub) => {
                                const isUnlimited = () =>
                                    sub().users.max == null || sub().users.max >= UNLIMITED_SEAT_THRESHOLD;
                                const canInviteAccountant = () =>
                                    sub().users.hasFreeAccountantSeat &&
                                    !sub().users.accountantAssigned &&
                                    state.auth.canAdd('users');

                                return (
                                    <div class="flex flex-wrap items-center gap-2 text-xs font-medium ml-auto">
                                        <div class="h-8 inline-flex items-center gap-1.5 px-3 rounded-xl border border-border bg-surface/50 text-foreground tabular-nums">
                                            <span
                                                class="size-2 rounded-full shrink-0"
                                                classList={{
                                                    'bg-emerald-500': isUnlimited() || sub().users.active < sub().users.max,
                                                    'bg-amber-500': !isUnlimited() && sub().users.active === sub().users.max,
                                                    'bg-rose-500': !isUnlimited() && sub().users.active > sub().users.max,
                                                }}
                                            />
                                            <span>
                                                Licencias: <strong>{sub().users.active}</strong> / {isUnlimited() ? '∞' : sub().users.max}
                                            </span>
                                        </div>

                                        <Show when={sub().users.hasFreeAccountantSeat}>
                                            <Show
                                                when={canInviteAccountant()}
                                                fallback={
                                                    <div class="h-8 inline-flex items-center gap-1.5 px-3 rounded-xl border border-primary/20 bg-primary/5 text-primary">
                                                        <span>Contador: {sub().users.accountantAssigned ? 'Asignado' : 'Disponible'}</span>
                                                    </div>
                                                }
                                            >
                                                <LinkButton
                                                    to="/users/new"
                                                    search={(prev: any) => ({ ...prev, tab: 'users', role: 'contador' })}
                                                    preload="intent"
                                                    variant="outline"
                                                    size="sm"
                                                    flat
                                                    icon={<PlusIcon class="size-3.5" />}
                                                    class="h-8 px-3 text-xs border-primary/30 bg-primary/8 hover:bg-primary/15 text-primary"
                                                >
                                                    Invitar contador (Gratis)
                                                </LinkButton>
                                            </Show>
                                        </Show>
                                    </div>
                                );
                            }}
                        </Show>
                    </div>
                </Show>

                {/* Toolbar — Roles */}
                <Show when={state.activeTab() === 'roles'}>
                    <SearchInput
                        value={state.rolesSearch()}
                        onSearch={state.handleRolesSearch}
                        placeholder="Buscar roles..."
                        class="max-w-md"
                    />
                </Show>
            </div>

            {/* Content */}
            <div class="flex-1 min-h-0 px-3 pb-3 sm:px-4 sm:pb-4 overflow-hidden">
                {/* Users tab — DataTable */}
                <Show when={state.activeTab() === 'users'}>
                    <div class="bg-card border border-border rounded-2xl shadow-card-soft h-full overflow-auto relative">
                        <DataTable
                            data={state.users()}
                            columns={state.columns() as any}
                            isLoading={state.usersQuery.isPending}
                            isPlaceholderData={state.usersQuery.isPlaceholderData}
                            pagination={{ pageIndex: state.page() - 1, pageSize: state.pageSize() }}
                            onPaginationChange={() => { }}
                            pageCount={state.usersMeta()?.pageCount ?? 1}
                            totalRows={state.totalUsers()}
                            cursorPagination={{
                                hasNextPage: state.hasNextPage(),
                                hasPrevPage: state.hasPrevPage(),
                                onNextPage: state.handleNextPage,
                                onPrevPage: state.handlePrevPage,
                                onFirstPage: state.handleFirstPage,
                                onLastPage: state.handleLastPage,
                                onPageSizeChange: state.handlePageSizeChange,
                            }}
                            sorting={state.sorting()}
                            onSortingChange={state.handleSortChange}
                            enableRowSelection={true}
                            rowSelection={state.rowSelection()}
                            onRowSelectionChange={state.setRowSelection}
                            getRowId={(row) => String(row.id)}
                            enableColumnPinning={true}
                            columnVisibility={state.columnVisibility()}
                            onColumnVisibilityChange={state.setColumnVisibility}
                            columnPinning={state.columnPinning()}
                            onColumnPinningChange={state.setColumnPinning}
                            onRowHover={state.handlePrefetchUser}
                            enableVirtualization={state.users().length > 25}
                            estimatedRowHeight={56}
                            emptyIcon={<UsersIcon />}
                            emptyMessage="No hay usuarios"
                            emptyDescription="Crea uno nuevo para comenzar"
                            tableRef={(table) => state.setTableInstance(table)}
                        />
                    </div>
                </Show>

                <Show when={state.activeTab() === 'roles'}>
                    <div class="h-full overflow-y-auto pr-1 pb-2">
                        <Show
                            when={!state.rolesQuery.isPending}
                            fallback={
                                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                                    <For each={Array(6)}>
                                        {() => <div class="h-44 bg-surface rounded-2xl animate-pulse" />}
                                    </For>
                                </div>
                            }
                        >
                            <Show
                                when={state.filteredRoles().length > 0}
                                fallback={
                                    <div class="flex flex-col items-center justify-center py-20 text-center">
                                        <IdCardIcon class="size-10 opacity-20 mb-4" />
                                        <p class="text-muted">
                                            {state.rolesSearch() ? 'Sin resultados para la búsqueda' : 'No hay roles definidos'}
                                        </p>
                                    </div>
                                }
                            >
                                <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
                                    <For each={state.filteredRoles()}>
                                        {(role) => (
                                            <RoleCard
                                                role={role}
                                                onPrefetch={() => state.handlePrefetchRole(role)}
                                                onDelete={() => state.handleDeleteRole(role)}
                                            />
                                        )}
                                    </For>
                                </div>
                            </Show>
                        </Show>
                    </div>
                </Show>
            </div>

            {/* Selection Bar */}
            <DataTableSelectionBar
                selectedCount={state.selectedCount()}
                totalRows={state.totalUsers()}
                onClearSelection={() => state.setRowSelection({})}
            >
                <SelectionBarAction icon={<CopyIcon class="size-4" />} label="Copiar" onClick={state.handleCopySelection} iconOnMobile />
                <SelectionBarSeparator />
                <Show when={state.selectedActiveCount() > 0 && state.selectedInactiveCount() === 0 && state.auth.canDelete('users')}>
                    <SelectionBarAction
                        icon={<BanIcon class="size-4" />} label="Desactivar" variant="danger"
                        onClick={state.handleBulkDelete} loading={state.bulkDeleteMutation.isPending} loadingText="Desactivando..."
                    />
                </Show>
                <Show when={state.selectedInactiveCount() > 0 && state.selectedActiveCount() === 0 && state.auth.canRestore('users')}>
                    <SelectionBarAction
                        icon={<RotateCcwIcon class="size-4" />} label="Restaurar" variant="success"
                        onClick={() => state.setShowBulkRestoreConfirm(true)} loading={state.bulkRestoreMutation.isPending} loadingText="Restaurando..."
                    />
                </Show>
                <Show when={state.selectedActiveCount() > 0 && state.selectedInactiveCount() > 0 && (state.auth.canDelete('users') || state.auth.canRestore('users'))}>
                    <DropdownMenu placement="top-start">
                        <DropdownMenu.Trigger variant="ghost" size="sm" class="h-8 px-2.5 text-sm gap-1.5 focus-visible:ring-0">
                            <span>Acciones</span>
                            <ChevronsUpDownIcon class="size-3.5" />
                        </DropdownMenu.Trigger>
                        <DropdownMenu.Content class="min-w-45">
                            <Show when={state.auth.canDelete('users')}>
                                <DropdownMenu.Item onSelect={state.handleBulkDelete} destructive>
                                    <BanIcon class="size-4 mr-2" />
                                    <span class="flex-1 font-medium">Desactivar Activos</span>
                                    <span class="bg-danger/20 text-danger font-bold text-xs px-1.5 py-0.5 rounded tabular-nums">{state.selectedActiveCount()}</span>
                                </DropdownMenu.Item>
                            </Show>
                            <Show when={state.auth.canRestore('users')}>
                                <DropdownMenu.Item onSelect={() => state.setShowBulkRestoreConfirm(true)}>
                                    <RotateCcwIcon class="size-4 mr-2 text-emerald-500" />
                                    <span class="flex-1 text-emerald-500 font-medium">Restaurar Inactivos</span>
                                    <span class="bg-emerald-500/20 text-emerald-500 font-bold text-xs px-1.5 py-0.5 rounded tabular-nums">{state.selectedInactiveCount()}</span>
                                </DropdownMenu.Item>
                            </Show>
                        </DropdownMenu.Content>
                    </DropdownMenu>
                </Show>
            </DataTableSelectionBar>

            {/* Dialogs */}
            <UserDeleteDialog
                user={state.deleteTarget()}
                onClose={() => state.setDeleteTarget(null)}
            />
            <ConfirmDialog
                isOpen={state.showBulkDeleteConfirm()}
                onClose={() => state.setShowBulkDeleteConfirm(false)}
                onConfirm={state.confirmBulkDelete}
                title={`Desactivar ${state.selectedActiveCount()} usuarios`}
                description="Los usuarios seleccionados quedarán inactivos. Podrás restaurarlos en cualquier momento."
                confirmLabel="Desactivar" loadingText="Desactivando..." variant="danger"
                isLoading={state.bulkDeleteMutation.isPending}
            />
            <ConfirmDialog
                isOpen={state.showBulkRestoreConfirm()}
                onClose={() => state.setShowBulkRestoreConfirm(false)}
                onConfirm={state.confirmBulkRestore}
                title={`Restaurar ${state.selectedInactiveCount()} usuarios`}
                description="Los usuarios seleccionados volverán a estar activos con todos sus roles."
                confirmLabel="Restaurar" loadingText="Restaurando..." variant="success"
                isLoading={state.bulkRestoreMutation.isPending}
            />
            <ConfirmDialog
                isOpen={state.confirmDeleteRole() !== null}
                onClose={() => state.setConfirmDeleteRole(null)}
                onConfirm={state.confirmDeleteRoleAction}
                title="Eliminar rol"
                description={`¿Eliminar "${state.confirmDeleteRole()?.name}"? Esta acción no se puede deshacer.`}
                variant="danger"
            />

            {/* Native Deep-Nested Routes for User and Role Modals */}
            <Outlet />
        </div>
    );
};

export default UsersRolesPage;
