import { Type, type Static } from '@sinclair/typebox';
import { ProfileEntityResponseSchema } from './profile.dto';
import { TaxRegimeTypeSchema } from './entities.dto';

// ============================================================================
// TENANTS & SAAS PROVISIONING SCHEMAS (TypeBox for Elysia routes & Eden Treaty)
// Standard: Request Bodies -> *BodySchema, Responses -> *ResponseSchema
// ============================================================================

/**
 * Shared company data fields — used by both Register and Onboard flows.
 * Single source of truth for tenant provisioning validation.
 */
const CompanyDataSchema = Type.Object({
    slug: Type.String({ minLength: 3, maxLength: 30, pattern: '^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])?$' }),
    ruc: Type.String({ minLength: 13, maxLength: 13, pattern: '^\\d{13}$' }),
    businessName: Type.String({ minLength: 3 }),
    tradeName: Type.Optional(Type.String()),
    businessType: Type.Optional(Type.String()),
    mainAddress: Type.Optional(Type.String()),
    obligadoContabilidad: Type.Optional(Type.Boolean()),
    contribuyenteEspecial: Type.Optional(Type.String()),
    taxRegimeType: Type.Optional(TaxRegimeTypeSchema),
    phone: Type.Optional(Type.String()),
    planId: Type.Optional(Type.Union([
        Type.Literal('free'),
        Type.Literal('starter_monthly'),
        Type.Literal('starter_yearly'),
        Type.Literal('pro_monthly'),
        Type.Literal('pro_yearly'),
        Type.Literal('enterprise_monthly'),
        Type.Literal('enterprise_yearly'),
    ])),
    turnstileToken: Type.Optional(Type.String()),
});

export const TenantRegisterBodySchema = Type.Composite([
    CompanyDataSchema,
    Type.Object({
        fullName: Type.String({ minLength: 3 }),
        username: Type.String({ minLength: 3, maxLength: 30, pattern: '^[a-z0-9._-]+$' }),
        cedula: Type.String({ minLength: 10, maxLength: 10, pattern: '^\\d{10}$' }),
        email: Type.String({ format: 'email' }),
        password: Type.String({ minLength: 8, maxLength: 128 }),
    }),
]);

export const TenantOnboardBodySchema = Type.Composite([
    CompanyDataSchema,
    Type.Object({
        cedula: Type.Optional(Type.String({ minLength: 10, maxLength: 10, pattern: '^\\d{10}$' })),
    }),
]);

export const TenantRucLookupSriSchema = Type.Object({
    razonSocial: Type.String(),
    nombreComercial: Type.Union([Type.String(), Type.Null()]),
    city: Type.Union([Type.String(), Type.Null()]),
    isActive: Type.Boolean(),
    isSociedad: Type.Boolean(),
    isRimpe: Type.Boolean(),
    obligadoContabilidad: Type.Boolean(),
    isContribuyenteEspecial: Type.Boolean(),
});

export const TenantRucLookupResponseSchema = Type.Object({
    available: Type.Boolean(),
    sri: Type.Union([TenantRucLookupSriSchema, Type.Null()]),
});

export const TenantHandoffRequestBodySchema = Type.Object({
    organizationId: Type.String({ minLength: 1 }),
    destinationSlug: Type.String({ minLength: 3, maxLength: 30 }),
});

export const TenantHandoffRequestResponseSchema = Type.Object({
    ticket: Type.String({ minLength: 1 }),
    redirectUrl: Type.String({ format: 'uri' }),
    expiresInSeconds: Type.Number(),
});

export const TenantHandoffConsumeBodySchema = Type.Object({
    ticket: Type.String({ minLength: 1 }),
});

export const TenantHandoffConsumeQuerySchema = TenantHandoffConsumeBodySchema;

export const TenantHandoffConsumeResponseSchema = Type.Object({
    organizationId: Type.String(),
    companyId: Type.Number(),
    slug: Type.String(),
});

// ============================================================================
// RESPONSE SCHEMAS
// ============================================================================

export const TenantRegisterUserResponseSchema = Type.Object({
    id: Type.String(),
    companyId: Type.Optional(Type.Number()),
    companySlug: Type.Union([Type.String(), Type.Null()]),
    username: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    email: Type.String(),
    isActive: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    lastLogin: Type.Optional(Type.Union([Type.Date(), Type.Null()])),
    entityId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    emailVerified: Type.Optional(Type.Boolean()),
    emailVerifiedAt: Type.Optional(Type.Union([Type.Date(), Type.Null()])),
    roles: Type.Array(Type.String()),
    permissions: Type.Array(Type.String()),
    entity: Type.Optional(ProfileEntityResponseSchema),
});

export const TenantRegisterResponseSchema = Type.Object({
    company: Type.Object({
        id: Type.Number(),
        slug: Type.String(),
        businessName: Type.String(),
        organizationId: Type.Optional(Type.String()),
    }),
    user: TenantRegisterUserResponseSchema,
});

export const TenantBrandingResponseSchema = Type.Object({
    id: Type.Number(),
    slug: Type.String(),
    businessName: Type.String(),
    tradeName: Type.Union([Type.String(), Type.Null()]),
    logoUrl: Type.Union([Type.String(), Type.Null()]),
    primaryColor: Type.String(),
    themeColor: Type.String(),
    loginBgUrl: Type.Union([Type.String(), Type.Null()]),
    apiUrl: Type.Optional(Type.String()),
    sseUrl: Type.Optional(Type.String()),
    turnstileSiteKey: Type.Optional(Type.String()),
});

export const DiscoverTenantItemResponseSchema = Type.Object({
    id: Type.Optional(Type.Number()),
    organizationId: Type.String(),
    slug: Type.String(),
    businessName: Type.String(),
    tradeName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    logoUrl: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

// ============================================================================
// CANONICAL INFERRED TYPES (Single Source of Truth)
// ============================================================================

export type TenantRegisterType = Static<typeof TenantRegisterBodySchema>;
export type TenantOnboardType = Static<typeof TenantOnboardBodySchema>;
export type TenantRegisterResponseType = Static<typeof TenantRegisterResponseSchema>;
export type TenantBrandingType = Static<typeof TenantBrandingResponseSchema>;
export type DiscoverTenantItemType = Static<typeof DiscoverTenantItemResponseSchema>;
export type AuthUserResponseType = Static<typeof TenantRegisterUserResponseSchema>;
export type TenantRucLookupResponseType = Static<typeof TenantRucLookupResponseSchema>;
