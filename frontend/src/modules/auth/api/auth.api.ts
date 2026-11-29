/**
 * auth.api.ts — Eden API fetchers for ERP Tenant Provisioning & Domain Services
 *
 * Session login & logout are handled natively by authClient (Better-Auth).
 */
import { api } from '@shared/lib/eden';
import { throwApiError } from '@shared/utils/api-errors';
import type { TenantRegisterType, TenantOnboardType, RbacAcceptInvitationType } from '@app/schema/dto';

export const authApi = {
    register: async (payload: TenantRegisterType, signal?: AbortSignal) => {
        const { data, error } = await api.tenants.register.post(payload, { fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
    createCompany: async (payload: TenantOnboardType, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['create-company'].post(payload, { fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
    requestTenantHandoff: async (organizationId: string, destinationSlug: string) => {
        const { data, error } = await api.tenants.handoff.request.post({ organizationId, destinationSlug });
        if (error) throwApiError(error);
        return data!;
    },
    consumeTenantHandoff: async (ticket: string) => {
        const { data, error } = await api.tenants.handoff.consume.get({ query: { ticket } });
        if (error) throwApiError(error);
        return data!;
    },
    acceptInvitation: async (payload: RbacAcceptInvitationType, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['accept-invitation'].post(payload, { fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
    checkSlug: async (slug: string, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['check-slug']({ slug }).get({ fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },

    checkRuc: async (ruc: string, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['check-ruc']({ ruc }).get({ fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
    lookupRuc: async (ruc: string, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['lookup-ruc']({ ruc }).get({ fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
    checkEmail: async (email: string, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['check-email']({ email }).get({ fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
    getTenantInfo: async (slug?: string, signal?: AbortSignal) => {
        const { data, error } = await api.tenants['tenant-info'].get({ query: { slug }, fetch: { signal } });
        if (error) throwApiError(error);
        return data!;
    },
};
