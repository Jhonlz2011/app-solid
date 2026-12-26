/**
 * profile.queries.ts — TanStack Query Hooks (read-only) for Profile module
 */
import { createQuery } from '@tanstack/solid-query';
import { STALE_TIME, GC_TIME } from '@shared/constants/cache.constants';
import { profileKeys } from './profile.keys';
import { profileApi } from './profile.api';

export function useProfile() {
    return createQuery(() => ({
        queryKey: profileKeys.me(),
        queryFn: ({ signal }) => profileApi.getMe(signal),
        staleTime: STALE_TIME.MEDIUM,
        gcTime: GC_TIME.DEFAULT,
    }));
}

export function useMySessions() {
    return createQuery(() => ({
        queryKey: profileKeys.sessions(),
        queryFn: ({ signal }) => profileApi.getMySessions(signal),
        staleTime: STALE_TIME.SHORT,
        gcTime: STALE_TIME.MEDIUM,
    }));
}
