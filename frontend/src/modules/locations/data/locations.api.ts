import { api } from '@shared/lib/eden';
import { throwApiError } from '@shared/utils/api-errors';
import type {
    LocationItem,
    LocationNode,
    LocationBodyType,
    LocationUpdateType,
    LocationReferences,
} from '@app/schema/dto';

// Re-export shared contracts for local module consumers
export type { LocationItem, LocationNode, LocationBodyType, LocationUpdateType, LocationReferences };

export const locationsApi = {
    list: async (warehouseId?: number, signal?: AbortSignal): Promise<LocationItem[]> => {
        const query = warehouseId !== undefined ? { warehouseId } : undefined;
        const { data, error } = await api.locations.get({ query, fetch: { signal } });
        if (error) throwApiError(error, signal);
        return (data as unknown as LocationItem[]) || [];
    },

    get: async (id: number, signal?: AbortSignal): Promise<LocationItem> => {
        const { data, error } = await api.locations({ id }).get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data as unknown as LocationItem;
    },

    create: async (body: LocationBodyType): Promise<LocationItem> => {
        const { data, error } = await api.locations.post(body);
        if (error) throwApiError(error);
        return data as unknown as LocationItem;
    },

    update: async (id: number, body: LocationUpdateType): Promise<LocationItem> => {
        const { data, error } = await api.locations({ id }).put(body);
        if (error) throwApiError(error);
        return data as unknown as LocationItem;
    },

    reparent: async (id: number, parentId: number | null): Promise<LocationItem> => {
        const { data, error } = await api.locations({ id }).reparent.patch({ parent_id: parentId });
        if (error) throwApiError(error);
        return data as unknown as LocationItem;
    },

    deactivate: async (id: number): Promise<void> => {
        const { error } = await api.locations({ id }).deactivate.patch();
        if (error) throwApiError(error);
    },

    restore: async (id: number): Promise<LocationItem> => {
        const { data, error } = await api.locations({ id }).restore.patch();
        if (error) throwApiError(error);
        return data as unknown as LocationItem;
    },

    checkReferences: async (id: number, signal?: AbortSignal): Promise<LocationReferences> => {
        const { data, error } = await api.locations({ id }).references.get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data! as LocationReferences;
    },

    hardDelete: async (id: number): Promise<{ success: boolean }> => {
        const { data, error } = await api.locations({ id }).delete();
        if (error) throwApiError(error);
        return data as { success: boolean };
    },

    bulkDeactivate: async (ids: (number | string)[]) => {
        const { data, error } = await api.locations.bulk.delete({ ids: ids.map(Number) });
        if (error) throwApiError(error);
        return data!;
    },

    bulkRestore: async (ids: (number | string)[]) => {
        const { data, error } = await api.locations.bulk.restore.patch({ ids: ids.map(Number) });
        if (error) throwApiError(error);
        return data!;
    },
};
