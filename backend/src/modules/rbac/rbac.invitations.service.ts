import { randomBytes } from 'node:crypto';
import { adminDb, withTenantContext } from '../../core/db';
import { authUsers, authUserRoles, authRoles, member, companies, verification, account } from '@app/schema/tables';
import { eq, sql, and, inArray, like, gt } from '@app/schema';
import { invalidateMembershipCache, invalidateUserSecurityFlagsCache } from '../../core/cache/auth-cache';
import { DomainError } from '../../core/errors';
import { broadcastToTenant } from '../../core/sse/events';
import { RealtimeEvents } from '@app/schema/realtime-events';
import { SYSTEM_ROLES } from '@app/schema/enums';
import { emailService } from '../../core/email';
import { resolveTenantUrl } from '../../config/better-auth';
import {
    invalidateUserRbacCache,
    invalidateUserFacetsCache,
    invalidateRolesListCache,
    assertCanManageTargetUser,
} from './rbac.permission.service';
import { logAudit } from './rbac.roles.service';
import { hashPassword } from '../../core/security';
import type { RbacUserCreateType, RbacUserCreateResponseType, RbacResendInvitationResponseType } from '@app/schema/backend';
import { createCredentialIdentity, replaceCredentialPassword } from '../auth/identity.service';
import {
    assertCallerCanAssignRoles,
    assertEntityBelongsToCompany,
    checkCompanySeatQuota,
    getTenantOrganizationId,
    hashInvitationToken,
    requireTenantMembership,
    sendEmailWithStatus,
} from './rbac.tenant-helpers';

/**
 * Create a new tenant user in dual mode:
 * - `invite` (default): creates PENDING membership with 72h SHA-256 activation token + email + copyable inviteUrl.
 * - `direct`: fast onboarding for new company employees with admin-assigned temporary password,
 *   emailVerified=true, ACTIVE membership, and mandatory password change on first login (must_change_password=true).
 *   Blocked if the email already belongs to an existing Zelys account (enforces multi-tenant consent).
 */
export async function createUser(
    data: RbacUserCreateType,
    currentUserId: string | number,
    companyId: number
): Promise<RbacUserCreateResponseType> {
    await requireTenantMembership(currentUserId, companyId);
    const organizationId = await getTenantOrganizationId(companyId);

    const uniqueRoleIds = [...new Set(data.roleIds ?? [])];
    if (uniqueRoleIds.length === 0) {
        throw new DomainError('Debes asignar al menos un rol al usuario', 400);
    }

    const mode: 'invite' | 'direct' = data.mode === 'direct' ? 'direct' : 'invite';
    const normalizedEmail = data.email.trim().toLowerCase();
    const baseUsername = normalizedEmail.split('@')[0].replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
    const normalizedUsername = (data.username?.trim() || baseUsername).toLowerCase();
    const displayName = data.username?.trim() || data.email.split('@')[0];

    // 1. Validate superadmin role exclusion, caller role hierarchy, and entity ownership in parallel
    const [superadminRole] = await Promise.all([
        adminDb.query.authRoles.findFirst({
            where: and(eq(authRoles.company_id, companyId), eq(authRoles.name, SYSTEM_ROLES.SUPERADMIN)),
        }),
        assertCallerCanAssignRoles(currentUserId, uniqueRoleIds, companyId),
        assertEntityBelongsToCompany(data.entityId, companyId),
    ]);
    if (superadminRole && uniqueRoleIds.includes(superadminRole.id)) {
        throw new DomainError('El rol superadmin es exclusivo del propietario de la empresa y no puede ser asignado', 403);
    }

    // 2. Validate global user, username uniqueness, and tenant membership
    const [existingGlobalUser, existingMember] = await Promise.all([
        adminDb.query.authUsers.findFirst({
            where: eq(authUsers.email, normalizedEmail),
            columns: { id: true, username: true, email: true, name: true },
        }),
        adminDb
            .select({ id: member.id })
            .from(member)
            .innerJoin(authUsers, eq(authUsers.id, member.userId))
            .where(and(
                eq(authUsers.email, normalizedEmail),
                eq(member.organizationId, organizationId)
            ))
            .limit(1),
    ]);

    if (existingMember.length > 0) {
        throw new DomainError('Ya existe un usuario con ese email en esta empresa', 409, { code: 'CONFLICT' });
    }

    if (mode === 'direct') {
        if (existingGlobalUser) {
            throw new DomainError(
                'Este correo ya tiene una cuenta en Zelys. Por seguridad multi-empresa, agrégalo mediante invitación para que confirme su acceso.',
                409,
                { code: 'CONFLICT' }
            );
        }
        if (typeof data.temporaryPassword !== 'string' || data.temporaryPassword.length < 8 || data.temporaryPassword.length > 128) {
            throw new DomainError('La contraseña temporal debe tener entre 8 y 128 caracteres', 400, { code: 'VALIDATION_ERROR' });
        }
    }

    if (!existingGlobalUser) {
        const existingUsername = await adminDb.query.authUsers.findFirst({
            where: eq(authUsers.username, normalizedUsername),
            columns: { id: true },
        });
        if (existingUsername) {
            throw new DomainError('Ya existe un usuario con ese nombre de usuario', 409, { code: 'CONFLICT' });
        }
    }

    // 3. Prepare mode-specific credentials/tokens before entering transaction
    const passwordHash = mode === 'direct' ? await hashPassword(data.temporaryPassword!) : undefined;
    const rawActivationToken = mode === 'invite' ? randomBytes(32).toString('hex') : null;
    const tokenHash = rawActivationToken ? hashInvitationToken(rawActivationToken) : null;
    const invitationExpiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);
    const mustChangePassword = mode === 'direct' ? (data.mustChangePassword !== false) : false;

    const newUser = await withTenantContext({ companyId, userId: currentUserId }, async (tx) => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(${companyId})`);

        // Quota enforcement inside advisory lock: prevents concurrent race conditions
        await checkCompanySeatQuota(companyId, uniqueRoleIds, tx);

        if (mode === 'direct') {
            const user = await createCredentialIdentity(tx, {
                id: Bun.randomUUIDv7(),
                name: displayName,
                username: normalizedUsername,
                displayUsername: displayName,
                email: normalizedEmail,
                passwordHash,
                companyId,
                emailVerified: true,
                mustChangePassword,
            });

            await tx.insert(member).values({
                id: Bun.randomUUIDv7(),
                organizationId,
                userId: user.id,
                role: 'member',
                status: 'ACTIVE',
                entityId: data.entityId || null,
            }).onConflictDoNothing();

            await tx.insert(authUserRoles).values(
                uniqueRoleIds.map((roleId) => ({
                    user_id: user.id,
                    role_id: roleId,
                    company_id: companyId,
                }))
            ).onConflictDoNothing();

            return { id: user.id, username: user.username || normalizedUsername, email: user.email };
        }

        const targetUser = existingGlobalUser
            ? { id: existingGlobalUser.id, username: existingGlobalUser.username || normalizedUsername, email: existingGlobalUser.email }
            : await (async () => {
                const created = await createCredentialIdentity(tx, {
                    id: Bun.randomUUIDv7(),
                    name: displayName,
                    username: normalizedUsername,
                    displayUsername: displayName,
                    email: normalizedEmail,
                    companyId,
                    emailVerified: false,
                    mustChangePassword: false,
                });
                return { id: created.id, username: created.username || normalizedUsername, email: created.email };
            })();

        await tx.insert(member).values({
            id: Bun.randomUUIDv7(),
            organizationId,
            userId: targetUser.id,
            role: 'member',
            status: 'PENDING',
            entityId: data.entityId || null,
        }).onConflictDoNothing();

        await tx.insert(authUserRoles).values(
            uniqueRoleIds.map((roleId) => ({
                user_id: targetUser.id,
                role_id: roleId,
                company_id: companyId,
            }))
        ).onConflictDoNothing();

        await tx.insert(verification).values({
            id: Bun.randomUUIDv7(),
            identifier: `invitation:${normalizedEmail}:${organizationId}`,
            value: tokenHash!,
            expiresAt: invitationExpiresAt,
        });

        return targetUser;
    });

    await Promise.all([
        invalidateMembershipCache(organizationId, newUser.id),
        invalidateUserSecurityFlagsCache(newUser.id),
        invalidateUserFacetsCache(companyId),
        invalidateRolesListCache(companyId),
    ]);
    broadcastToTenant(companyId, RealtimeEvents.USER.CREATED, { id: newUser.id }, RealtimeEvents.ROOMS.USERS);

    const membershipStatus: 'ACTIVE' | 'PENDING' = mode === 'direct' ? 'ACTIVE' : 'PENDING';
    if (currentUserId) {
        logAudit(currentUserId, 'INSERT', 'user', newUser.id, {
            username: newUser.username,
            email: normalizedEmail,
            roleIds: uniqueRoleIds,
            entityId: data.entityId ?? null,
            mode,
            membershipStatus,
            mustChangePassword,
            existingGlobalUser: Boolean(existingGlobalUser),
        }, undefined, companyId);
    }

    // Resolve company metadata & URLs for immediate admin feedback + optional email delivery
    const [[comp], assignedRoles, inviter] = await Promise.all([
        adminDb
            .select({
                business_name: companies.business_name,
                trade_name: companies.trade_name,
                slug: companies.slug,
            })
            .from(companies)
            .where(eq(companies.id, companyId))
            .limit(1),
        adminDb
            .select({ name: authRoles.name })
            .from(authRoles)
            .where(and(inArray(authRoles.id, uniqueRoleIds), eq(authRoles.company_id, companyId))),
        currentUserId
            ? adminDb.query.authUsers.findFirst({
                where: eq(authUsers.id, String(currentUserId)),
                columns: { name: true, displayUsername: true, username: true },
            })
            : Promise.resolve(null),
    ]);

    const companyName = comp ? (comp.trade_name || comp.business_name) : 'Zelys ERP';
    const tenantBaseUrl = comp ? resolveTenantUrl(comp.slug) : resolveTenantUrl('');
    const roleNames = assignedRoles.map((r) => r.name);
    const inviterName = inviter?.name || inviter?.displayUsername || inviter?.username || undefined;
    const loginUrl = `${tenantBaseUrl}/login`;
    const existingFlag = existingGlobalUser ? '&existing=1' : '';
    const inviteUrl = rawActivationToken
        ? `${tenantBaseUrl}/accept-invitation?token=${rawActivationToken}&email=${encodeURIComponent(normalizedEmail)}${existingFlag}`
        : undefined;

    let emailSent = false;
    let emailError: string | undefined;

    if (mode === 'invite' && data.sendEmail !== false && inviteUrl) {
        const delivery = await sendEmailWithStatus(() =>
            emailService.sendOrganizationInvitationEmail(normalizedEmail, {
                companyName,
                inviteUrl,
                roleNames,
                userName: existingGlobalUser?.name || displayName,
                inviterName,
            })
        );
        emailSent = delivery.emailSent;
        emailError = delivery.emailError;
    } else if (mode === 'direct' && data.sendEmail === true) {
        const delivery = await sendEmailWithStatus(() =>
            emailService.sendDirectCredentialsEmail(normalizedEmail, {
                companyName,
                loginUrl,
                username: newUser.username,
                roleNames,
                userName: displayName,
                inviterName,
            })
        );
        emailSent = delivery.emailSent;
        emailError = delivery.emailError;
    }

    return {
        id: newUser.id,
        username: newUser.username,
        email: newUser.email,
        mode,
        membershipStatus,
        emailSent,
        ...(emailError ? { emailError } : {}),
        ...(inviteUrl ? { inviteUrl } : {}),
        loginUrl,
    };
}

/**
 * Regenerates a 72h SHA-256 invitation link for a PENDING member, attempts email delivery,
 * and returns the copyable inviteUrl + delivery status.
 */
export async function resendUserInvitation(
    userId: string | number,
    currentUserId: string | number,
    companyId: number,
): Promise<RbacResendInvitationResponseType> {
    const userIdStr = String(userId);
    const currentUserIdStr = String(currentUserId);

    const [, membership] = await Promise.all([
        requireTenantMembership(currentUserIdStr, companyId),
        requireTenantMembership(userIdStr, companyId, { active: false }),
    ]);
    if (membership.status !== 'PENDING') {
        throw new DomainError('Este usuario ya aceptó su invitación o no se encuentra pendiente', 409, { code: 'CONFLICT' });
    }
    await assertCanManageTargetUser(currentUserIdStr, userIdStr, companyId, 'reenviar la invitación de');

    const targetUser = await adminDb.query.authUsers.findFirst({
        where: eq(authUsers.id, userIdStr),
        columns: { id: true, email: true, name: true, username: true, emailVerified: true },
    });
    if (!targetUser) {
        throw new DomainError('Usuario no encontrado', 404);
    }

    const normalizedEmail = targetUser.email.trim().toLowerCase();
    const identifier = `invitation:${normalizedEmail}:${membership.organizationId}`;
    const rawActivationToken = randomBytes(32).toString('hex');
    const tokenHash = hashInvitationToken(rawActivationToken);
    const invitationExpiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000);

    await adminDb.transaction(async (tx) => {
        await tx.delete(verification).where(eq(verification.identifier, identifier));
        await tx.insert(verification).values({
            id: Bun.randomUUIDv7(),
            identifier,
            value: tokenHash,
            expiresAt: invitationExpiresAt,
        });
    });

    const [[comp], assignedRoles, [existingAccount], inviter] = await Promise.all([
        adminDb
            .select({ business_name: companies.business_name, trade_name: companies.trade_name, slug: companies.slug })
            .from(companies)
            .where(eq(companies.id, companyId))
            .limit(1),
        withTenantContext({ companyId }, async (tx) => tx
            .select({ name: authRoles.name })
            .from(authUserRoles)
            .innerJoin(authRoles, and(
                eq(authUserRoles.role_id, authRoles.id),
                eq(authUserRoles.company_id, authRoles.company_id),
            ))
            .where(and(eq(authUserRoles.user_id, userIdStr), eq(authUserRoles.company_id, companyId)))),
        adminDb
            .select({ id: account.id })
            .from(account)
            .where(eq(account.userId, targetUser.id))
            .limit(1),
        adminDb.query.authUsers.findFirst({
            where: eq(authUsers.id, currentUserIdStr),
            columns: { name: true, displayUsername: true, username: true },
        }),
    ]);

    const companyName = comp ? (comp.trade_name || comp.business_name) : 'Zelys ERP';
    const tenantBaseUrl = comp ? resolveTenantUrl(comp.slug) : resolveTenantUrl('');
    const isExisting = Boolean(targetUser.emailVerified || existingAccount);
    const existingFlag = isExisting ? '&existing=1' : '';
    const inviteUrl = `${tenantBaseUrl}/accept-invitation?token=${rawActivationToken}&email=${encodeURIComponent(normalizedEmail)}${existingFlag}`;
    const inviterName = inviter?.name || inviter?.displayUsername || inviter?.username || undefined;

    const delivery = await sendEmailWithStatus(() =>
        emailService.sendOrganizationInvitationEmail(normalizedEmail, {
            companyName,
            inviteUrl,
            roleNames: assignedRoles.map((r) => r.name),
            userName: targetUser.name || targetUser.username,
            inviterName,
        })
    );

    logAudit(currentUserIdStr, 'UPDATE', 'verification', userIdStr, { action: 'resend_invitation', emailSent: delivery.emailSent }, undefined, companyId);

    return {
        success: true,
        email: normalizedEmail,
        emailSent: delivery.emailSent,
        ...(delivery.emailError ? { emailError: delivery.emailError } : {}),
        inviteUrl,
    };
}

/**
 * Accept user invitation: verifies SHA-256 hashed activation token, checks seat quota atomically,
 * sets initial password for new users (without trimming) or activates consent-based membership for existing users.
 */
export async function acceptUserInvitation(data: { token: string; email: string; password?: string }) {
    const normalizedEmail = data.email.trim().toLowerCase();
    const invitationPrefix = `invitation:${normalizedEmail}:`;
    const tokenHash = hashInvitationToken(data.token.trim());

    // Pre-hash password outside the DB transaction so Argon2id CPU work
    // never holds a pooled connection or pg_advisory_xact_lock.
    const preHashedPassword =
        typeof data.password === 'string' && data.password.length >= 8
            ? await hashPassword(data.password)
            : null;

    const result = await adminDb.transaction(async (tx) => {
        // Delete-and-return is the atomic one-use claim. If any subsequent
        // validation fails, the transaction rolls back and the invitation
        // remains available for a legitimate retry.
        const [tokenRecord] = await tx
            .delete(verification)
            .where(and(
                like(verification.identifier, `${invitationPrefix}%`),
                eq(verification.value, tokenHash),
                gt(verification.expiresAt, new Date()),
            ))
            .returning({ id: verification.id, identifier: verification.identifier });

        if (!tokenRecord) {
            throw new DomainError('El enlace de invitación es inválido o expiró', 400);
        }

        const invitedOrganizationId = tokenRecord.identifier.slice(invitationPrefix.length);
        if (!invitedOrganizationId) {
            throw new DomainError('La invitación no está vinculada a una organización válida', 400);
        }

        const [company] = await tx
            .select({ id: companies.id, isActive: companies.is_active })
            .from(companies)
            .where(eq(companies.organization_id, invitedOrganizationId))
            .limit(1);
        if (!company || !company.isActive) {
            throw new DomainError('La empresa asociada a esta invitación no está disponible', 403);
        }

        await tx.execute(sql`SELECT pg_advisory_xact_lock(${company.id})`);

        const targetUser = await tx.query.authUsers.findFirst({
            where: eq(authUsers.email, normalizedEmail),
            columns: { id: true, emailVerified: true, is_active: true },
        });
        if (!targetUser) throw new DomainError('Usuario no encontrado', 404);
        if (targetUser.is_active === false) {
            throw new DomainError('Esta cuenta se encuentra desactivada', 403);
        }

        const [invitedMembership] = await tx
            .select({ id: member.id, status: member.status })
            .from(member)
            .where(and(
                eq(member.userId, targetUser.id),
                eq(member.organizationId, invitedOrganizationId),
            ))
            .limit(1);
        if (!invitedMembership) {
            throw new DomainError('La invitación no pertenece a este usuario', 403);
        }
        if (invitedMembership.status !== 'PENDING') {
            throw new DomainError('Esta invitación ya fue procesada o la membresía fue revocada', 409);
        }

        const [existingAccount] = await tx
            .select({ id: account.id })
            .from(account)
            .where(eq(account.userId, targetUser.id))
            .limit(1);
        const isExistingUser = Boolean(targetUser.emailVerified || existingAccount);

        const assignedRoles = await tx
            .select({ roleId: authUserRoles.role_id })
            .from(authUserRoles)
            .where(and(
                eq(authUserRoles.user_id, targetUser.id),
                eq(authUserRoles.company_id, company.id),
            ));
        await checkCompanySeatQuota(company.id, assignedRoles.map((r) => r.roleId), tx);

        if (!isExistingUser) {
            // Preserve exact password bytes (never .trim() passwords)
            if (!preHashedPassword) {
                throw new DomainError('Debes definir una contraseña de al menos 8 caracteres', 400);
            }
            await replaceCredentialPassword(tx, targetUser.id, preHashedPassword);

            await tx.update(authUsers)
                .set({ emailVerified: true, is_active: true, updatedAt: new Date() })
                .where(eq(authUsers.id, targetUser.id));
        }

        await tx.update(member)
            .set({ status: 'ACTIVE', suspendedAt: null, suspendedBy: null })
            .where(eq(member.id, invitedMembership.id));

        return {
            organizationId: invitedOrganizationId,
            companyId: company.id,
            userId: targetUser.id,
            isExistingUser,
        };
    });

    await Promise.all([
        invalidateUserRbacCache(result.userId, result.companyId),
        invalidateMembershipCache(result.organizationId, result.userId),
        invalidateUserSecurityFlagsCache(result.userId),
        invalidateUserFacetsCache(result.companyId),
        invalidateRolesListCache(result.companyId),
    ]);
    broadcastToTenant(result.companyId, RealtimeEvents.USER.UPDATED, { userId: result.userId }, RealtimeEvents.ROOMS.USERS);

    return {
        success: true,
        email: normalizedEmail,
        organizationId: result.organizationId,
        requiresLogin: true,
        isExistingUser: result.isExistingUser,
    };
}
