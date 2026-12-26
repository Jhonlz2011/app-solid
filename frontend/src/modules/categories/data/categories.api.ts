import { api } from '@shared/lib/eden';
import { throwApiError } from '@shared/utils/api-errors';
import type { CategoryFormData, CategoryUpdateData } from '@app/schema/frontend';
import type {
    CategoryNode,
    CategoryDetail,
    CategoryFormSchemaData,
    CategoryReferences,
} from '@app/schema/dto';

// =============================================================================
// API Client — Categories (/api/categories)
// =============================================================================

export const categoriesApi = {
    listCategories: async (flat = false, signal?: AbortSignal): Promise<CategoryNode[]> => {
        const { data, error } = await api.categories.get({
            query: { flat: flat ? 'true' : undefined },
            fetch: { signal },
        });
        if (error) throwApiError(error, signal);
        return (data as CategoryNode[]) || [];
    },

    getCategory: async (id: number, signal?: AbortSignal): Promise<CategoryDetail> => {
        const { data, error } = await api.categories({ id }).get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data as CategoryDetail;
    },

    getCategoryFormSchema: async (id: number, signal?: AbortSignal): Promise<CategoryFormSchemaData> => {
        const { data, error } = await api.categories({ id })['form-schema'].get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data as CategoryFormSchemaData;
    },

    createCategory: async (body: CategoryFormData): Promise<CategoryNode> => {
        const { data, error } = await api.categories.post(body);
        if (error) throwApiError(error);
        return data as CategoryNode;
    },

    updateCategory: async (id: number, body: CategoryUpdateData): Promise<CategoryNode> => {
        const { data, error } = await api.categories({ id }).put(body);
        if (error) throwApiError(error);
        return data as CategoryNode;
    },

    reparent: async (id: number, parentId: number | null): Promise<CategoryNode> => {
        const { data, error } = await api.categories({ id }).reparent.patch({ parent_id: parentId });
        if (error) throwApiError(error);
        return data as CategoryNode;
    },

    deactivateCategory: async (id: number): Promise<CategoryNode> => {
        const { data, error } = await api.categories({ id }).deactivate.patch();
        if (error) throwApiError(error);
        return data as CategoryNode;
    },

    restoreCategory: async (id: number): Promise<CategoryNode> => {
        const { data, error } = await api.categories({ id }).restore.patch();
        if (error) throwApiError(error);
        return data as CategoryNode;
    },

    checkReferences: async (id: number, signal?: AbortSignal): Promise<CategoryReferences> => {
        const { data, error } = await api.categories({ id }).references.get({ fetch: { signal } });
        if (error) throwApiError(error, signal);
        return data as CategoryReferences;
    },

    hardDelete: async (id: number): Promise<{ success: boolean }> => {
        const { data, error } = await api.categories({ id }).delete();
        if (error) throwApiError(error);
        return data as { success: boolean };
    },

    reorderCategories: async (items: Array<{ id: number; sort_order: number }>): Promise<{ updated: number }> => {
        const { data, error } = await api.categories.reorder.patch({ items });
        if (error) throwApiError(error);
        return data as { updated: number };
    },

    bulkDeactivate: async (ids: number[]): Promise<{ success: boolean; count: number }> => {
        const { data, error } = await api.categories.bulk.delete({ ids });
        if (error) throwApiError(error);
        return data as { success: boolean; count: number };
    },

    bulkRestore: async (ids: number[]): Promise<{ success: boolean; count: number }> => {
        const { data, error } = await api.categories.bulk.restore.patch({ ids });
        if (error) throwApiError(error);
        return data as { success: boolean; count: number };
    },
};
