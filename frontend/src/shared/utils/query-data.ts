/**
 * Safely reads TanStack Solid Query `.data` without triggering SolidJS `<Suspense>`
 * boundaries while the query is still in `pending` state.
 *
 * In `@tanstack/solid-query`, accessing `query.data` invokes Solid's resource getter
 * and suspends the nearest `<Suspense>` ancestor when `query.isPending` is true.
 */
export function safeQueryData<TData>(
    query: { isPending: boolean; data: TData | undefined },
): TData | undefined {
    return query.isPending ? undefined : query.data;
}
