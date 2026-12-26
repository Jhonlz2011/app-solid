import { createQuery, createMutation, queryOptions, useQueryClient } from '@tanstack/solid-query';
import { saasApi } from './saas.api';
import { broadcast, BroadcastEvents } from '@shared/store/broadcast.store';
import type { UpgradePlanBodyType } from '@app/schema/backend';

export const saasKeys = {
    all: ['saas'] as const,
    plans: () => [...saasKeys.all, 'plans'] as const,
    addons: () => [...saasKeys.all, 'addons'] as const,
    documentPacks: () => [...saasKeys.all, 'document-packs'] as const,
    subscription: () => [...saasKeys.all, 'subscription', 'me'] as const,
};

export const saasQueries = {
    plans: () =>
        queryOptions({
            queryKey: saasKeys.plans(),
            queryFn: ({ signal }) => saasApi.getPlans(signal),
            staleTime: 1000 * 60 * 30, // 30 mins
        }),
    subscription: () =>
        queryOptions({
            queryKey: saasKeys.subscription(),
            queryFn: ({ signal }) => saasApi.getMySubscription(signal),
            staleTime: 1000 * 60 * 5, // 5 mins
        }),
};

export function useSaasPlans() {
    return createQuery(() => saasQueries.plans());
}

export function useTenantSubscription() {
    return createQuery(() => saasQueries.subscription());
}

export function useUpgradePlan() {
    const queryClient = useQueryClient();
    return createMutation(() => ({
        mutationFn: (body: UpgradePlanBodyType) => saasApi.upgradePlan(body),
        onSuccess: () => {
            queryClient.invalidateQueries({ queryKey: saasKeys.subscription() });
            broadcast.emit(BroadcastEvents.SUBSCRIPTION_UPDATED, undefined, { remoteOnly: true });
        },
    }));
}
