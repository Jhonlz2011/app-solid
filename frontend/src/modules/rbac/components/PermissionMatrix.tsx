import { Component, For, Show, createSignal, createMemo, createEffect } from 'solid-js';
import {
    RBAC_MODULE_CATEGORIES,
    getRbacModuleLabel,
    getRbacActionLabel,
    getRbacPermissionDescription,
} from '@app/schema/utils';
import { ActionBadge } from '@display/Badge';
import { EmptyState } from '@display/EmptyState';
import Checkbox from '@form/Checkbox';
import { SearchInput } from '@form/SearchInput';
import Button from '@form/Button';
import Tooltip from '@overlay/Tooltip';
import { cn } from '@shared/lib/utils';
import { ChevronRightIcon } from '@icons/ChevronRightIcon';
import { ChevronsUpDownIcon } from '@icons/ChevronsUpDownIcon';
import { LockIcon } from '@icons/LockIcon';
import { SearchXIcon } from '@icons/SearchXIcon';

// ============================================
// TYPES & CONSTANTS
// ============================================

/** Canonical operational workflow order for actions inside each module */
const ACTION_ORDER: Record<string, number> = {
    read: 0,
    create: 1,
    add: 1,
    update: 2,
    edit: 2,
    approve: 3,
    delete: 4,
    restore: 5,
    destroy: 6,
    export: 7,
    import: 8,
    assign: 9,
    unassign: 10,
    audit: 11,
};

export interface PermissionItem {
    slug: string;
    module?: string;
    action?: string;
    description?: string | null;
    planAllowed?: boolean;
}

export interface PermissionMatrixProps {
    /** All available permissions */
    allPermissions: PermissionItem[];
    /** Currently selected permission slugs (controlled) */
    selectedSlugs: Set<string>;
    /** Callback when a single permission is toggled */
    onToggle: (slug: string) => void;
    /** Callback when an entire module is toggled */
    onModuleToggle: (prefix: string, selected: boolean) => void;
    /** Optional bulk selection callback for quick preset buttons */
    onBulkSelect?: (slugs: string[]) => void;
    /** Optional external search term — if omitted, renders its own SearchInput */
    search?: string;
    /** Module display name overrides */
    moduleLabels?: Record<string, string>;
    /** Whether to show the built-in search input */
    showSearch?: boolean;
    /** Disables all toggles (read-only mode) */
    disabled?: boolean;
    /** Actions blocked for this role (e.g. ['delete', 'destroy'] for contador) */
    blockedActions?: readonly string[];
    /** Tooltip reason shown on blocked action lock icon */
    blockedActionsReason?: string;
    /** Pulls sticky toolbar flush against FormDialog top border when matrix is the first child */
    flushTop?: boolean;
}

interface ModuleGroup {
    module: string;
    label: string;
    perms: PermissionItem[];
}

interface CategoryGroup {
    id: string;
    label: string;
    modules: ModuleGroup[];
}

// ============================================
// COMPONENT
// ============================================

/**
 * PermissionMatrix — Reusable widget for assigning permissions.
 * Renders permissions grouped by business category and module in Spanish,
 * with logical action ordering, zero-CLS checkboxes, quick presets, and selected-only audit filter.
 * Single source of truth for labels: `@app/schema/utils`.
 */
export const PermissionMatrix: Component<PermissionMatrixProps> = (props) => {
    const [internalSearch, setInternalSearch] = createSignal('');
    const [onlySelected, setOnlySelected] = createSignal(false);
    const [expandedModules, setExpandedModules] = createSignal<Set<string>>(new Set());

    const search = () => props.search ?? internalSearch();
    const isDisabled = () => Boolean(props.disabled);
    const blockedSet = createMemo(() => new Set(props.blockedActions ?? []));

    const isActionBlocked = (action: string) => blockedSet().has(action);

    // Allowed permissions (omitting uncontracted plan modules)
    const allowedPermissions = createMemo(() =>
        props.allPermissions.filter(p => p.planAllowed !== false)
    );

    // Group permissions by module in logical operational order
    const groupedByModule = createMemo(() => {
        const map = new Map<string, PermissionItem[]>();
        for (const perm of allowedPermissions()) {
            const moduleName = perm.module || perm.slug.split('.')[0];
            if (!map.has(moduleName)) map.set(moduleName, []);
            map.get(moduleName)!.push(perm);
        }
        for (const perms of map.values()) {
            perms.sort((a, b) => {
                const actA = a.action || a.slug.split('.')[1] || '';
                const actB = b.action || b.slug.split('.')[1] || '';
                const rankA = ACTION_ORDER[actA] ?? 99;
                const rankB = ACTION_ORDER[actB] ?? 99;
                if (rankA !== rankB) return rankA - rankB;
                return a.slug.localeCompare(b.slug);
            });
        }
        return map;
    });

    const resolveModuleLabel = (moduleName: string) =>
        props.moduleLabels?.[moduleName] ?? getRbacModuleLabel(moduleName);

    // Group modules by business category + filter by search & selected-only toggle
    const categorizedGroups = createMemo<CategoryGroup[]>(() => {
        const term = search().trim().toLowerCase();
        const filterSelected = onlySelected();
        const selected = props.selectedSlugs;
        const modMap = groupedByModule();
        const assignedModules = new Set<string>();

        const filterPerms = (perms: PermissionItem[]) =>
            filterSelected ? perms.filter((p) => selected.has(p.slug)) : perms;

        const matchesModule = (moduleName: string, perms: PermissionItem[], categoryLabel: string) => {
            if (!term) return true;
            if (categoryLabel.toLowerCase().includes(term)) return true;
            if (resolveModuleLabel(moduleName).toLowerCase().includes(term)) return true;
            if (moduleName.toLowerCase().includes(term)) return true;
            return perms.some(p => {
                const action = p.action || p.slug.split('.')[1] || '';
                const actionLabel = getRbacActionLabel(action).toLowerCase();
                const desc = (p.description || getRbacPermissionDescription(moduleName, action)).toLowerCase();
                return p.slug.toLowerCase().includes(term) || actionLabel.includes(term) || desc.includes(term);
            });
        };

        const categories: CategoryGroup[] = [];

        for (const cat of RBAC_MODULE_CATEGORIES) {
            const modules: ModuleGroup[] = [];
            for (const modName of cat.modules) {
                const rawPerms = modMap.get(modName);
                if (!rawPerms || rawPerms.length === 0) continue;
                assignedModules.add(modName);
                const visiblePerms = filterPerms(rawPerms);
                if (visiblePerms.length === 0) continue;
                if (matchesModule(modName, visiblePerms, cat.label)) {
                    modules.push({ module: modName, label: resolveModuleLabel(modName), perms: visiblePerms });
                }
            }
            if (modules.length > 0) {
                categories.push({ id: cat.key, label: cat.label, modules });
            }
        }

        // Fallback category for any module not yet listed in RBAC_MODULE_CATEGORIES
        const uncategorized: ModuleGroup[] = [];
        for (const [modName, rawPerms] of modMap.entries()) {
            if (assignedModules.has(modName)) continue;
            const visiblePerms = filterPerms(rawPerms);
            if (visiblePerms.length === 0) continue;
            if (matchesModule(modName, visiblePerms, 'Otros módulos')) {
                uncategorized.push({ module: modName, label: resolveModuleLabel(modName), perms: visiblePerms });
            }
        }
        if (uncategorized.length > 0) {
            categories.push({ id: 'otros', label: 'Otros módulos', modules: uncategorized });
        }

        return categories;
    });

    const visibleModuleNames = createMemo(() =>
        categorizedGroups().flatMap(c => c.modules.map(m => m.module))
    );

    // Auto-expand matched modules while searching or filtering selected-only
    let prevHadFilter = false;
    createEffect(() => {
        const hasFilter = search().trim().length > 0 || onlySelected();
        if (hasFilter) {
            setExpandedModules(new Set<string>(visibleModuleNames()));
        } else if (prevHadFilter) {
            setExpandedModules(new Set<string>());
        }
        prevHadFilter = hasFilter;
    });

    const toggleExpand = (module: string) => {
        const next = new Set(expandedModules());
        if (next.has(module)) next.delete(module);
        else next.add(module);
        setExpandedModules(next);
    };

    const hasExpandedVisible = createMemo(() =>
        visibleModuleNames().some((name) => expandedModules().has(name))
    );

    const toggleExpandAll = () => {
        if (hasExpandedVisible()) {
            setExpandedModules(new Set<string>());
        } else {
            setExpandedModules(new Set(visibleModuleNames()));
        }
    };

    // Single O(N) memoized pass for per-module selection counts & checkbox states
    const moduleStats = createMemo(() => {
        const stats = new Map<string, { selected: number; total: number; state: 'none' | 'some' | 'all' }>();
        const blocked = blockedSet();
        const selectedSlugs = props.selectedSlugs;

        for (const [moduleName, perms] of groupedByModule().entries()) {
            let selectedTotal = 0;
            let eligibleTotal = 0;
            let eligibleSelected = 0;

            for (const p of perms) {
                const isSelected = selectedSlugs.has(p.slug);
                if (isSelected) selectedTotal++;

                const action = p.action || p.slug.split('.')[1] || '';
                if (!blocked.has(action)) {
                    eligibleTotal++;
                    if (isSelected) eligibleSelected++;
                }
            }

            const state: 'none' | 'some' | 'all' =
                eligibleTotal === 0 || eligibleSelected === 0
                    ? 'none'
                    : eligibleSelected === eligibleTotal
                        ? 'all'
                        : 'some';

            stats.set(moduleName, { selected: selectedTotal, total: perms.length, state });
        }

        return stats;
    });

    // Quick preset handlers
    const handleSelectReadOnly = () => {
        if (isDisabled() || !props.onBulkSelect) return;
        const slugs = allowedPermissions()
            .filter(p => (p.action || p.slug.split('.')[1]) === 'read' && !isActionBlocked('read'))
            .map(p => p.slug);
        props.onBulkSelect(slugs);
    };

    const handleSelectAll = () => {
        if (isDisabled() || !props.onBulkSelect) return;
        const slugs = allowedPermissions()
            .filter(p => !isActionBlocked(p.action || p.slug.split('.')[1] || ''))
            .map(p => p.slug);
        props.onBulkSelect(slugs);
    };

    const handleClearAll = () => {
        if (isDisabled() || !props.onBulkSelect) return;
        setOnlySelected(false);
        props.onBulkSelect([]);
    };

    const totalSelectableCount = createMemo(() =>
        allowedPermissions().filter(p => !isActionBlocked(p.action || p.slug.split('.')[1] || '')).length
    );

    const selectedAllowedCount = createMemo(() => {
        let count = 0;
        for (const p of allowedPermissions()) {
            if (props.selectedSlugs.has(p.slug)) count++;
        }
        return count;
    });

    return (
        <div class="permission-matrix space-y-3">
            {/* Sticky Toolbar — sealed flush against FormDialog scrollport padding (-top-4 -mx-5 px-5) */}
            <div
                class={cn(
                    'space-y-2.5 sticky -top-4 z-20 -mx-5 px-5 pt-3 pb-2.5 bg-card border-b border-border/60',
                    props.flushTop && '-mt-4',
                )}
            >
                <div class="flex items-center gap-2">
                    <Show when={props.showSearch !== false}>
                        <SearchInput
                            value={search()}
                            onSearch={setInternalSearch}
                            placeholder="Buscar módulo, acción o descripción..."
                            class="flex-1"
                        />
                    </Show>
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={toggleExpandAll}
                        disabled={visibleModuleNames().length === 0}
                        class="shrink-0 gap-1.5"
                    >
                        <ChevronsUpDownIcon class="size-3.5" />
                        <span>{hasExpandedVisible() ? 'Colapsar' : 'Expandir'}</span>
                    </Button>
                </div>

                {/* Compact Quick Actions + Selected Filter + Single Counter */}
                <div class="flex flex-wrap items-center justify-between gap-2">
                    <div class="flex flex-wrap items-center gap-1.5">
                        <Show when={!isDisabled() && props.onBulkSelect}>
                            <Button
                                type="button"
                                variant="outline"
                                flat
                                size="sm"
                                class="h-7 px-2.5 text-xs font-medium"
                                onClick={handleSelectReadOnly}
                            >
                                Solo lectura
                            </Button>
                            <Button
                                type="button"
                                variant="outline"
                                flat
                                size="sm"
                                class="h-7 px-2.5 text-xs font-medium"
                                onClick={handleSelectAll}
                                disabled={selectedAllowedCount() >= totalSelectableCount()}
                            >
                                Todo
                            </Button>
                            <Button
                                type="button"
                                variant="ghost-danger"
                                size="sm"
                                class="h-7 px-2.5 text-xs font-medium"
                                onClick={handleClearAll}
                                disabled={selectedAllowedCount() === 0}
                            >
                                Limpiar
                            </Button>
                        </Show>

                        <Show when={selectedAllowedCount() > 0 || onlySelected()}>
                            <Button
                                type="button"
                                variant="outline"
                                flat
                                size="sm"
                                onClick={() => setOnlySelected((v) => !v)}
                                class={cn(
                                    'h-7 px-2.5 text-xs font-medium',
                                    onlySelected() && 'border-primary/50 bg-primary/10 text-primary hover:bg-primary/15 hover:border-primary/60',
                                )}
                            >
                                Seleccionados
                            </Button>
                        </Show>
                    </div>

                    <span class="text-xs text-muted tabular-nums ml-auto">
                        <strong class="text-text">{selectedAllowedCount()}</strong> / {totalSelectableCount()}
                    </span>
                </div>
            </div>

            {/* Category -> Module Groups */}
            <div class="space-y-4">
                <For each={categorizedGroups()}>
                    {(category) => (
                        <div class="space-y-1.5">
                            <div class="flex items-center gap-2 px-1">
                                <span class="text-[11px] font-semibold uppercase tracking-wider text-muted">
                                    {category.label}
                                </span>
                                <div class="h-px flex-1 bg-border/50" />
                            </div>

                            <div class="space-y-1.5">
                                <For each={category.modules}>
                                    {(group) => {
                                        const stat = () => moduleStats().get(group.module) ?? { selected: 0, total: group.perms.length, state: 'none' as const };
                                        const state = () => stat().state;
                                        const isExpanded = () => expandedModules().has(group.module);
                                        const selectedInMod = () => stat().selected;

                                        return (
                                            <div class="border border-border/80 rounded-xl overflow-hidden bg-card">
                                                {/* Module header */}
                                                <div
                                                    role="button"
                                                    tabIndex={0}
                                                    onClick={() => toggleExpand(group.module)}
                                                    onKeyDown={(e) => {
                                                        if (e.key === 'Enter' || e.key === ' ') {
                                                            e.preventDefault();
                                                            toggleExpand(group.module);
                                                        }
                                                    }}
                                                    class="w-full flex items-center gap-3 px-3.5 py-2.5 bg-surface/30 hover:bg-surface/50 transition-colors text-left cursor-pointer select-none"
                                                >
                                                    <ChevronRightIcon
                                                        class={`size-4 text-muted transition-transform duration-200 shrink-0 ${isExpanded() ? 'rotate-90' : ''}`}
                                                    />

                                                    <div onClick={(e: MouseEvent) => e.stopPropagation()}>
                                                        <Checkbox
                                                            checked={state() === 'all'}
                                                            indeterminate={state() === 'some'}
                                                            disabled={isDisabled()}
                                                            onChange={() => props.onModuleToggle(group.module, state() !== 'all')}
                                                        />
                                                    </div>

                                                    <span class="font-semibold text-sm text-text flex-1 truncate">
                                                        {group.label}
                                                    </span>

                                                    <span
                                                        class={cn(
                                                            'text-xs px-2 py-0.5 rounded-full tabular-nums font-medium shrink-0',
                                                            selectedInMod() > 0
                                                                ? 'badge-counter-tone badge-tone-primary'
                                                                : 'bg-surface text-muted',
                                                        )}
                                                    >
                                                        {selectedInMod()}/{stat().total}
                                                    </span>
                                                </div>

                                                {/* Permissions grid — zero-CLS buttons (fixed border, no nested <label>, no scroll jump) */}
                                                <Show when={isExpanded()}>
                                                    <div class="p-2.5 grid grid-cols-1 sm:grid-cols-2 gap-1.5 border-t border-border/60 bg-card">
                                                        <For each={group.perms}>
                                                            {(perm) => {
                                                                const action = perm.action || perm.slug.split('.')[1] || '';
                                                                const blocked = () => isActionBlocked(action);
                                                                const checked = () => props.selectedSlugs.has(perm.slug);
                                                                const description = () =>
                                                                    perm.description || getRbacPermissionDescription(group.module, action);
                                                                const interactive = () => !isDisabled() && !blocked();

                                                                return (
                                                                    <button
                                                                        type="button"
                                                                        role="checkbox"
                                                                        aria-checked={checked()}
                                                                        aria-disabled={!interactive()}
                                                                        disabled={!interactive()}
                                                                        onClick={() => {
                                                                            if (interactive()) {
                                                                                props.onToggle(perm.slug);
                                                                            }
                                                                        }}
                                                                        class={cn(
                                                                            'w-full min-h-10 flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg border text-left transition-colors select-none',
                                                                            blocked()
                                                                                ? 'opacity-55 cursor-not-allowed border-border/50 bg-surface/20'
                                                                                : isDisabled()
                                                                                    ? checked()
                                                                                        ? 'cursor-default border-primary/25 bg-primary/5'
                                                                                        : 'cursor-default border-border/40 bg-surface/10'
                                                                                    : checked()
                                                                                        ? 'cursor-pointer border-primary/40 bg-primary/8 hover:bg-primary/12'
                                                                                        : 'cursor-pointer border-border/40 bg-card hover:bg-surface/40 hover:border-border',
                                                                        )}
                                                                    >
                                                                        <Checkbox
                                                                            checked={checked()}
                                                                            disabled={!interactive()}
                                                                            class="pointer-events-none shrink-0"
                                                                            tabIndex={-1}
                                                                        />
                                                                        <ActionBadge action={action} />
                                                                        <span class="text-xs text-muted truncate flex-1">
                                                                            {description()}
                                                                        </span>
                                                                        <Show when={blocked()}>
                                                                            <Tooltip content={props.blockedActionsReason || 'Acción restringida para este rol'}>
                                                                                <LockIcon class="size-3.5 text-muted shrink-0" />
                                                                            </Tooltip>
                                                                        </Show>
                                                                    </button>
                                                                );
                                                            }}
                                                        </For>
                                                    </div>
                                                </Show>
                                            </div>
                                        );
                                    }}
                                </For>
                            </div>
                        </div>
                    )}
                </For>
            </div>

            <Show when={categorizedGroups().length === 0}>
                <EmptyState
                    icon={<SearchXIcon class="size-8 text-muted/40" />}
                    message={
                        search().trim()
                            ? `Sin permisos para "${search().trim()}"`
                            : 'No hay permisos seleccionados'
                    }
                    description={
                        onlySelected()
                            ? 'Desactiva el filtro "Seleccionados" para ver todos los permisos disponibles.'
                            : 'Prueba con otro módulo o acción.'
                    }
                    action={
                        <div class="flex items-center gap-2">
                            <Show when={search().trim()}>
                                <Button type="button" variant="outline" flat size="sm" onClick={() => setInternalSearch('')}>
                                    Limpiar búsqueda
                                </Button>
                            </Show>
                            <Show when={onlySelected()}>
                                <Button type="button" variant="outline" flat size="sm" onClick={() => setOnlySelected(false)}>
                                    Ver todos
                                </Button>
                            </Show>
                        </div>
                    }
                />
            </Show>
        </div>
    );
};

export default PermissionMatrix;
