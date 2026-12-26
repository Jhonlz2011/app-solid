import { Type, type Static } from '@sinclair/typebox';

// ============================================================================
// PROFILE TYPEBOX SCHEMAS (Elysia Routes & Eden Treaty)
// Standard: Request Bodies -> *BodySchema, Responses -> *ResponseSchema
// ============================================================================

export const ProfileEntityResponseSchema = Type.Object({
    id: Type.String(),
    businessName: Type.String(),
    isClient: Type.Boolean(),
    isSupplier: Type.Boolean(),
    isEmployee: Type.Boolean(),
});

import type { MenuItemStatus } from '../enums';
import { MenuItemStatusSchema } from './settings.dto';

export interface ModuleConfig {
    key: string;
    label: string;
    icon?: string;
    path?: string;
    pathAlias?: string;
    permission?: string;
    status?: MenuItemStatus;
    children?: ModuleConfig[];
}

export const ModuleConfigSchema = Type.Unsafe<ModuleConfig>(
    Type.Recursive((Self) =>
        Type.Object({
            key: Type.String(),
            label: Type.String(),
            icon: Type.Optional(Type.String()),
            path: Type.Optional(Type.String()),
            pathAlias: Type.Optional(Type.String()),
            permission: Type.Optional(Type.String()),
            status: Type.Optional(MenuItemStatusSchema),
            children: Type.Optional(Type.Array(Self)),
        }),
        { $id: 'ModuleConfig' }
    )
);

export const ProfileResponseSchema = Type.Object({
    id: Type.String(),
    companyId: Type.Number(),
    companySlug: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    organizationId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    membershipStatus: Type.Optional(Type.Union([Type.Literal('ACTIVE'), Type.Literal('SUSPENDED'), Type.Literal('REMOVED'), Type.Null()])),
    email: Type.String({ format: 'email' }),
    name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    username: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    image: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    twoFactorEnabled: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    entityId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    isActive: Type.Optional(Type.Union([Type.Boolean(), Type.Null()])),
    mustChangePassword: Type.Optional(Type.Boolean()),
    lastLogin: Type.Optional(Type.Union([Type.Date(), Type.Null()])),
    emailVerified: Type.Optional(Type.Boolean()),
    emailVerifiedAt: Type.Optional(Type.Union([Type.String(), Type.Date(), Type.Null()])),
    roles: Type.Array(Type.String()),
    permissions: Type.Array(Type.String()),
    plan: Type.Optional(Type.String()),
    planName: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    planStatus: Type.Optional(Type.String()),
    planPeriodEnd: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    gracePeriodEndsAt: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    features: Type.Optional(Type.Record(Type.String(), Type.Union([Type.Boolean(), Type.Number()]))),
    entity: Type.Optional(ProfileEntityResponseSchema),
    sessionId: Type.String(),
    modules: Type.Optional(Type.Array(ModuleConfigSchema)),
    pendingInvitationsCount: Type.Optional(Type.Number()),
});

export const UpdateProfileBodySchema = Type.Object({
    username: Type.Optional(Type.String({ minLength: 3, maxLength: 30 })),
    name: Type.Optional(Type.String({ minLength: 1 })),
});

export const UpdateProfileResponseSchema = Type.Object({
    success: Type.Literal(true),
    message: Type.Optional(Type.String()),
    user: Type.Optional(Type.Object({
        id: Type.String(),
        email: Type.String(),
        username: Type.String(),
        name: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        image: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    })),
});

export const UserSessionResponseSchema = Type.Object({
    id: Type.String(),
    user_agent: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    ip_address: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    location: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    created_at: Type.Union([Type.Date(), Type.String()]),
    is_current: Type.Boolean(),
});

export const MfaVerifyBodySchema = Type.Object({
    code: Type.String({ minLength: 6, maxLength: 32 }),
    mode: Type.Optional(Type.Union([Type.Literal('totp'), Type.Literal('backup')])),
});

export const MfaVerifyResponseSchema = Type.Object({
    success: Type.Boolean(),
});

export const ChangePasswordBodySchema = Type.Object({
    currentPassword: Type.String({ minLength: 1 }),
    newPassword: Type.String({ minLength: 8 }),
});

// ============================================================================
// CANONICAL INFERRED TYPES (Single Source of Truth)
// ============================================================================

export type UpdateProfileBodyType = Static<typeof UpdateProfileBodySchema>;
export type ProfileEntityType = Static<typeof ProfileEntityResponseSchema>;
export type ProfileType = Static<typeof ProfileResponseSchema>;
export type UpdateProfileType = Static<typeof UpdateProfileResponseSchema>;
export type UserSessionType = Static<typeof UserSessionResponseSchema>;
