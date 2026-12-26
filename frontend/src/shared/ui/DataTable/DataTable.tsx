// Reusable DataTable with TanStack Table + Virtual Scrolling + Pagination
import {
    For,
    Index,
    Show,
    JSX,
    createSignal,
    createMemo,
    splitProps,
    onMount,
} from 'solid-js';
import {
    createSolidTable,
    flexRender,
    getCoreRowModel,
    getFilteredRowModel,
    getSortedRowModel,
    type ColumnDef,
    type SortingState,
    type VisibilityState,
    type RowSelectionState,
    type ColumnPinningState,
    type PaginationState,
    type Table,
    type Row,
    type Updater,
} from '@tanstack/solid-table';
import { createVirtualizer } from '@tanstack/solid-virtual';
import { Table as TableRoot, TableBody, TableCell, TableHead, TableHeader, TableRow } from '../table';
import { Skeleton } from '@display/Skeleton';
import { EmptyState } from '@display/EmptyState';
import Button from '@form/Button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@form/Select';
import { cn } from '@shared/lib/utils';
import { ChevronRightIcon } from '@icons/ChevronRightIcon';
import { ChevronLeftIcon } from '@icons/ChevronLeftIcon';
import { ChevronsLeftIcon } from '@icons/ChevronsLeftIcon';
import { ChevronsRightIcon } from '@icons/ChevronsRightIcon';

// =============================================================================
// Column Pinning Helper
// =============================================================================

type CSSProperties = { [key: string]: string | number };

function getHeaderPinningStyles(column: {
    getIsPinned: () => false | 'left' | 'right';
    getStart: (position?: 'left' | 'center' | 'right') => number;
    getAfter: (position?: 'left' | 'center' | 'right') => number;
    getSize: () => number;
}): { className: string; style: CSSProperties } {
    const isPinned = column.getIsPinned();
    const colSize = column.getSize();

    if (!isPinned) {
        return { className: '', style: { width: `${colSize}px` } };
    }

    const isLeft = isPinned === 'left';
    const position = isLeft ? column.getStart('left') : column.getAfter('right');

    return {
        // z-[30]: header pinned cells sit above body pinned cells (z-[10]) and body rows
        // bg-card: solid opaque bg so content doesn't bleed through on horizontal scroll
        className: 'sticky z-[30] bg-card',
        style: {
            ...(isLeft ? { left: `${position}px` } : { right: `${position}px` }),
            width: `${colSize}px`,
            minWidth: `${colSize}px`,
            maxWidth: `${colSize}px`,
        }
    };
}

function getCellPinningStyles(column: {
    getIsPinned: () => false | 'left' | 'right';
    getStart: (position?: 'left' | 'center' | 'right') => number;
    getAfter: (position?: 'left' | 'center' | 'right') => number;
    getSize: () => number;
}): { className: string; style: CSSProperties } {
    const isPinned = column.getIsPinned();
    const colSize = column.getSize();

    if (!isPinned) {
        return { className: '', style: { width: `${colSize}px` } };
    }

    const isLeft = isPinned === 'left';
    const position = isLeft ? column.getStart('left') : column.getAfter('right');

    return {
        // z-[10]: lower than header pinned cells (z-[30]), higher than normal content (z-auto)
        // No bg here — background is applied via group selectors in DataTableRow to inherit
        // row hover / selected states correctly
        className: 'sticky z-[10]',
        style: {
            ...(isLeft ? { left: `${position}px` } : { right: `${position}px` }),
            width: `${colSize}px`,
            minWidth: `${colSize}px`,
            maxWidth: `${colSize}px`,
        }
    };
}

// Keep legacy export for any external usage
// function getCommonPinningStyles(column: {
//     getIsPinned: () => false | 'left' | 'right';
//     getStart: (position?: 'left' | 'center' | 'right') => number;
//     getAfter: (position?: 'left' | 'center' | 'right') => number;
//     getSize: () => number;
// }): { className: string; style: CSSProperties } {
//     return getCellPinningStyles(column);
// }

// =============================================================================
// DataTable Types
// =============================================================================

export interface DataTableProps<TData> {
    // Data
    data: TData[];
    columns: ColumnDef<TData>[];
    isLoading?: boolean;
    isPlaceholderData?: boolean; // For flash prevention with keepPreviousData

    // Pagination (server-side)
    pagination: PaginationState;
    onPaginationChange: (updater: PaginationState | ((prev: PaginationState) => PaginationState)) => void;
    pageCount: number;
    totalRows: number;
    pageSizeOptions?: number[];

    // Cursor Pagination (optional - overrides default navigation)
    // When provided, these handlers are used instead of TanStack's built-in methods
    cursorPagination?: {
        hasNextPage: boolean;
        hasPrevPage: boolean;
        onNextPage: () => void;
        onPrevPage: () => void;
        onFirstPage: () => void;
        onLastPage?: () => void;
        onPageSizeChange?: (size: number) => void;
    };

    // Server-side sorting (controlled)
    sorting?: SortingState;
    onSortingChange?: (updater: Updater<SortingState>) => void;

    // Row identity
    getRowId?: (row: TData) => string;

    // Selection
    enableRowSelection?: boolean | ((row: Row<TData>) => boolean);
    rowSelection?: RowSelectionState;
    onRowSelectionChange?: (updater: RowSelectionState | ((prev: RowSelectionState) => RowSelectionState)) => void;

    // Column features
    enableColumnPinning?: boolean;
    initialColumnPinning?: ColumnPinningState;
    columnVisibility?: VisibilityState;
    onColumnVisibilityChange?: (updater: VisibilityState | ((prev: VisibilityState) => VisibilityState)) => void;
    columnPinning?: ColumnPinningState;
    onColumnPinningChange?: (updater: ColumnPinningState | ((prev: ColumnPinningState) => ColumnPinningState)) => void;

    // Row interactions
    onRowClick?: (row: TData) => void;
    onRowHover?: (row: TData) => void;

    // Virtualization
    enableVirtualization?: boolean;
    estimatedRowHeight?: number;

    // Empty state
    emptyIcon?: JSX.Element;
    emptyMessage?: string;
    emptyDescription?: string;
    emptyAction?: JSX.Element;

    // Expose table instance for external control (e.g., column configuration)
    tableRef?: (table: Table<TData>) => void;

    // Custom class for container
    class?: string;
}

// =============================================================================
// DataTable Component
// =============================================================================

export function DataTable<TData>(props: DataTableProps<TData>): JSX.Element {
    // Split props for cleaner access
    const [local] = splitProps(props, [
        'data',
        'columns',
        'isLoading',
        'isPlaceholderData',
        'pagination',
        'onPaginationChange',
        'pageCount',
        'totalRows',
        'pageSizeOptions',
        'cursorPagination',
        'sorting',
        'onSortingChange',
        'getRowId',
        'enableRowSelection',
        'rowSelection',
        'onRowSelectionChange',
        'enableColumnPinning',
        'initialColumnPinning',
        'columnVisibility',
        'onColumnVisibilityChange',
        'columnPinning',
        'onColumnPinningChange',
        'onRowClick',
        'onRowHover',
        'enableVirtualization',
        'estimatedRowHeight',
        'emptyIcon',
        'emptyMessage',
        'emptyDescription',
        'emptyAction',
        'tableRef',
        'class',
    ]);

    // Cursor pagination helpers - use cursor handlers if provided, otherwise use table methods
    const useCursor = () => !!local.cursorPagination;
    const canGoNext = () => useCursor() ? local.cursorPagination!.hasNextPage : table.getCanNextPage();
    const canGoPrev = () => useCursor() ? local.cursorPagination!.hasPrevPage : table.getCanPreviousPage();
    const goNext = () => useCursor() ? local.cursorPagination!.onNextPage() : table.nextPage();
    const goPrev = () => useCursor() ? local.cursorPagination!.onPrevPage() : table.previousPage();
    const goFirst = () => useCursor() ? local.cursorPagination!.onFirstPage() : table.setPageIndex(0);
    const goLast = () => {
        if (useCursor()) {
            return local.cursorPagination!.onLastPage?.();
        }
        return table.setPageIndex(table.getPageCount() - 1);
    };
    const hasLastPage = () => useCursor() ? !!local.cursorPagination!.onLastPage : true;

    // Internal state (used when not controlled externally)
    const [internalSorting, setInternalSorting] = createSignal<SortingState>([]);
    const [internalColumnVisibility, setInternalColumnVisibility] = createSignal<VisibilityState>({});
    const [internalColumnPinning, setInternalColumnPinning] = createSignal<ColumnPinningState>(
        local.initialColumnPinning ?? { left: [], right: [] }
    );

    // Use controlled or internal state
    const currentSorting = () => local.sorting ?? internalSorting();
    const columnVisibility = () => local.columnVisibility ?? internalColumnVisibility();
    const columnPinning = () => local.columnPinning ?? internalColumnPinning();

    // Container ref for virtualization
    let tableContainerRef: HTMLDivElement | undefined;

    // Create table instance
    const table = createSolidTable({
        get data() { return local.data; },
        get columns() { return local.columns; },
        getCoreRowModel: getCoreRowModel(),
        getFilteredRowModel: getFilteredRowModel(),
        getSortedRowModel: getSortedRowModel(),
        getRowId: local.getRowId ?? ((row: any) => String(row.id)),

        // Sorting — server-side when controlled, client-side when not
        manualSorting: !!local.onSortingChange,
        onSortingChange: (updater) => {
            if (local.onSortingChange) {
                local.onSortingChange(updater);
            } else {
                setInternalSorting((prev) =>
                    typeof updater === 'function' ? updater(prev) : updater
                );
            }
        },

        // Selection
        enableRowSelection: local.enableRowSelection ?? false,
        onRowSelectionChange: local.onRowSelectionChange as any,

        // Visibility
        onColumnVisibilityChange: (updater) => {
            if (local.onColumnVisibilityChange) {
                local.onColumnVisibilityChange(updater as any);
            } else {
                setInternalColumnVisibility((prev) =>
                    typeof updater === 'function' ? updater(prev) : updater
                );
            }
        },

        // Column Pinning
        enableColumnPinning: local.enableColumnPinning ?? true,
        onColumnPinningChange: (updater) => {
            const handlePinning = (prev: ColumnPinningState) => {
                const newState = typeof updater === 'function' ? updater(prev) : updater;
                // Keep 'actions' always at the end of right pinned columns
                if (newState.right && newState.right.length > 0) {
                    const withoutActions = newState.right.filter((id) => id !== 'actions');
                    newState.right = [...withoutActions, 'actions'];
                }
                return newState;
            };

            if (local.onColumnPinningChange) {
                local.onColumnPinningChange((prev) => handlePinning(prev));
            } else {
                setInternalColumnPinning(handlePinning);
            }
        },

        // Pagination (server-side)
        manualPagination: true,
        get pageCount() { return local.pageCount; },
        get rowCount() { return local.totalRows; },
        onPaginationChange: local.onPaginationChange as any,

        // State
        state: {
            get sorting() { return currentSorting(); },
            get rowSelection() { return local.rowSelection ?? {}; },
            get columnVisibility() { return columnVisibility(); },
            get columnPinning() { return columnPinning(); },
            get pagination() { return local.pagination; },
        },
    });

    // Container ref (reactive signal so virtualizer initializes reliably on mount)
    const [scrollContainer, setScrollContainer] = createSignal<HTMLDivElement | null>(null);

    // Expose table instance to parent
    onMount(() => {
        local.tableRef?.(table);
    });

    // Single stable virtualizer instance (prevents ResizeObserver/listener churn on row changes)
    const rowVirtualizer = createVirtualizer({
        get count() {
            return local.enableVirtualization ? table.getRowModel().rows.length : 0;
        },
        getScrollElement: () => scrollContainer(),
        estimateSize: () => local.estimatedRowHeight ?? 52,
        overscan: 5,
        get enabled() {
            return Boolean(local.enableVirtualization && scrollContainer());
        },
    });
    const isVirtualized = () => Boolean(local.enableVirtualization && scrollContainer());

    // Pagination options (always includes active pageSize so Kobalte Select never renders blank)
    const pageSizes = createMemo(() => {
        const base = local.pageSizeOptions ?? [10, 20, 30, 50];
        const current = local.pagination.pageSize;
        if (current > 0 && !base.includes(current)) {
            return [...base, current].sort((a, b) => a - b);
        }
        return base;
    });

    return (
        <div class={`flex flex-col h-full ${local.class ?? ''}`}>
            {/* Table Container with Virtual Scroll */}
            <div
                ref={setScrollContainer}
                class="flex-1 overflow-x-auto overflow-y-auto relative transition-opacity duration-150"
                style={{
                    ...(local.enableVirtualization ? { contain: 'strict' } : {}),
                    'will-change': local.enableVirtualization ? 'transform' : 'auto',
                }}
            >
                <TableRoot>
                    {/* Header */}
                    <TableHeader class="sticky top-0 z-[20] bg-card">
                        <For each={table.getHeaderGroups()}>
                            {(headerGroup) => (
                                <TableRow>
                                    <For each={headerGroup.headers}>
                                        {(header) => {
                                            const pinning = createMemo(() => getHeaderPinningStyles(header.column));

                                            return (
                                                <TableHead
                                                    class={cn(
                                                        'text-xs tracking-wider text-muted font-semibold',
                                                        pinning().className,
                                                    )}
                                                    style={pinning().style}
                                                >
                                                    <Show when={!header.isPlaceholder}>
                                                        {flexRender(header.column.columnDef.header, header.getContext())}
                                                    </Show>
                                                </TableHead>
                                            );
                                        }}
                                    </For>
                                </TableRow>
                            )}
                        </For>
                    </TableHeader>

                    {/* Body */}
                    <TableBody
                        style={
                            isVirtualized()
                                ? { height: `${rowVirtualizer.getTotalSize()}px`, position: 'relative' }
                                : undefined
                        }
                    >
                        <Show
                            when={!local.isLoading}
                            fallback={
                                <For each={Array(8).fill(0)}>
                                    {() => (
                                        <TableRow class="hover:bg-transparent">
                                            <For each={table.getVisibleLeafColumns()}>
                                                {(col) => {
                                                    const pinning = createMemo(() => getCellPinningStyles(col));
                                                    return (
                                                        <TableCell class={cn('bg-card', col.getIsPinned() && pinning().className)} style={pinning().style}>
                                                            <Skeleton class="h-5 w-full rounded-md" />
                                                        </TableCell>
                                                    );
                                                }}
                                            </For>
                                        </TableRow>
                                    )}
                                </For>
                            }
                        >
                            <Show
                                when={table.getRowModel().rows.length > 0}
                                fallback={
                                    <TableRow>
                                        <TableCell colSpan={local.columns.length} class="h-full">
                                            <EmptyState
                                                icon={local.emptyIcon}
                                                message={local.emptyMessage ?? 'No hay datos'}
                                                description={local.emptyDescription ?? 'No se encontraron registros'}
                                                action={local.emptyAction}
                                            />
                                        </TableCell>
                                    </TableRow>
                                }
                            >
                                <Show
                                    when={isVirtualized()}
                                    fallback={
                                        // Non-virtualized rows — <Index> tracks by position,
                                        // preserving DOM nodes (and scroll) when data changes.
                                        <Index each={table.getRowModel().rows}>
                                            {(row) => (
                                                <DataTableRow
                                                    row={row()}
                                                    onRowClick={local.onRowClick}
                                                    onRowHover={local.onRowHover}
                                                />
                                            )}
                                        </Index>
                                    }
                                >
                                    {/* Virtualized rows */}
                                    <For each={rowVirtualizer.getVirtualItems()}>
                                        {(virtualRow) => {
                                            const row = table.getRowModel().rows[virtualRow.index];
                                            return (
                                                <DataTableRow
                                                    row={row}
                                                    onRowClick={local.onRowClick}
                                                    onRowHover={local.onRowHover}
                                                    virtualRow={virtualRow}
                                                    measureElement={rowVirtualizer.measureElement}
                                                />
                                            );
                                        }}
                                    </For>
                                </Show>
                            </Show>
                        </Show>
                    </TableBody>
                </TableRoot>
            </div>

            {/* Pagination Controls */}
            <div class="flex-shrink-0 p-3 border-t border-border bg-card">
                <div class="flex flex-col sm:flex-row items-center justify-end gap-4">
                    <div class="flex items-center gap-4 lg:gap-8 order-1 sm:order-2">
                        {/* Page size selector */}
                        <div class="flex items-center gap-2">
                            <p class="text-sm font-medium text-muted hidden sm:inline">Filas por página</p>
                            <Select
                                value={local.pagination.pageSize}
                                onChange={(val) => {
                                    const size = Number(val);
                                    if (useCursor() && local.cursorPagination?.onPageSizeChange) {
                                        local.cursorPagination.onPageSizeChange(size);
                                    } else {
                                        table.setPageSize(size);
                                    }
                                }}
                                options={pageSizes()}
                                disallowEmptySelection
                                itemComponent={(itemProps) => (
                                    <SelectItem item={itemProps.item}>{itemProps.item.rawValue}</SelectItem>
                                )}
                            >
                                <SelectTrigger class="h-8 min-w-[74px] w-auto px-2.5 text-sm">
                                    <SelectValue<number>>{(state) => state.selectedOption()}</SelectValue>
                                </SelectTrigger>
                                <SelectContent />
                            </Select>
                        </div>

                        {/* Page indicator - show different text for cursor mode */}


                        {/* Navigation buttons */}
                        <div class="flex items-center gap-1.5">
                            <Button
                                variant="outline"
                                size="icon_md"
                                class="hidden lg:flex"
                                onClick={goFirst}
                                disabled={!canGoPrev()}
                            >
                                <span class="sr-only">Primera página</span>
                                <ChevronsLeftIcon class="size-4" />
                            </Button>
                            <Button
                                variant="outline"
                                size="icon_md"
                                onClick={goPrev}
                                disabled={!canGoPrev()}
                            >
                                <span class="sr-only">Anterior</span>
                                <ChevronLeftIcon class="size-4" />
                            </Button>
                            <Button
                                variant="outline"
                                size="icon_md"
                                onClick={goNext}
                                disabled={!canGoNext()}
                            >
                                <span class="sr-only">Siguiente</span>
                                <ChevronRightIcon class="size-4" />
                            </Button>
                            {/* Last page button - show for offset pagination or cursor with edges */}
                            <Show when={hasLastPage()}>
                                <Button
                                    variant="outline"
                                    size="icon_md"
                                    class="hidden lg:flex"
                                    onClick={goLast}
                                    disabled={!canGoNext()}
                                >
                                    <span class="sr-only">Última página</span>
                                    <ChevronsRightIcon class="size-4" />
                                </Button>
                            </Show>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}

// =============================================================================
// DataTableRow Component (extracted for virtualization)
// =============================================================================

interface DataTableRowProps<TData> {
    row: Row<TData>;
    onRowClick?: (row: TData) => void;
    onRowHover?: (row: TData) => void;
    virtualRow?: { start: number; size: number; index: number };
    measureElement?: (el: HTMLElement | null) => void;
}

function DataTableRow<TData>(props: DataTableRowProps<TData>): JSX.Element {
    const isSelected = () => props.row.getIsSelected();

    return (
        <TableRow
            ref={(el) => props.measureElement?.(el)}
            data-index={props.virtualRow?.index}
            class={`group ${isSelected()
                ? 'row-selected bg-row-selected hover:bg-row-selected-hover'
                : 'hover:bg-table-hover'
                }`}
            style={
                props.virtualRow
                    ? {
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${props.virtualRow.start}px)`,
                    }
                    : undefined
            }
            onClick={() => props.onRowClick?.(props.row.original)}
            onMouseEnter={() => props.onRowHover?.(props.row.original)}
        >
            <For each={props.row.getVisibleCells()}>
                {(cell) => {
                    const pinning = createMemo(() => getCellPinningStyles(cell.column));
                    const isPinned = () => cell.column.getIsPinned();

                    return (
                        <TableCell
                            class={cn(
                                // Base backgrounds that respond to row state via group selectors
                                'bg-card',
                                'group-[.row-selected]:bg-row-selected',
                                'group-[.row-selected]:group-hover:bg-row-selected-hover',
                                'group-[&:not(.row-selected)]:group-hover:bg-table-hover',
                                // Pinning: sticky + z-[10] (only when pinned)
                                isPinned() && pinning().className,
                            )}
                            style={pinning().style}
                            onClick={(e) => cell.column.id === 'select' && e.stopPropagation()}
                        >
                            {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                    );
                }}
            </For>
        </TableRow>
    );
}

// =============================================================================
// Exports
// =============================================================================

// export { getCommonPinningStyles };
export type { DataTableRowProps };
