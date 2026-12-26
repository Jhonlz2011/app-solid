import { api } from '@shared/lib/eden';
import { throwApiError } from '@shared/utils/api-errors';
import type { UpgradePlanBodyType } from '@app/schema/backend';

export const saasApi = {
    getPlans: async (signal?: AbortSignal) => {
        const { data, error } = await api.saas.plans.get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data!;
    },

    getAddons: async (signal?: AbortSignal) => {
        const { data, error } = await api.saas.addons.get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data!;
    },

    getDocumentPacks: async (signal?: AbortSignal) => {
        const { data, error } = await api.saas['document-packs'].get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data!;
    },

    getMySubscription: async (signal?: AbortSignal) => {
        const { data, error } = await api.saas.subscription.me.get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data!;
    },

    upgradePlan: async (body: UpgradePlanBodyType) => {
        const { data, error } = await api.saas.subscription.upgrade.post(body);
        if (error) throwApiError(error);
        return data!;
    },
};
