import { toast } from 'solid-sonner';
import { SYSTEM_ROLES, type PermissionSlug, type RbacModule } from '@app/schema/enums';
import { copyToClipboard } from '@shared/utils/clipboard';

export const ACCOUNTANT_BLOCKED_ACTIONS = ['delete', 'destroy'] as const;

export interface RolePolicySubject {
    name?: string | null;
    is_system?: boolean | null;
}

export interface RolePolicyAuth {
    hasRole: (role: string) => boolean;
    canRead: (module: RbacModule) => boolean;
    canEdit: (module: RbacModule) => boolean;
    canDelete: (module: RbacModule) => boolean;
    hasPermission: (slug: PermissionSlug) => boolean;
}

export interface RolePolicy {
    isSuperadmin: boolean;
    isAccountant: boolean;
    isSystem: boolean;
    isCallerSuperadmin: boolean;
    isReadOnly: boolean;
    isNameLocked: boolean;
    canEditRole: boolean;
    canEditSystemRole: boolean;
    canEditPerms: boolean;
    canReadPerms: boolean;
    canDeleteRole: boolean;
    canManageUsers: boolean;
    blockedActions: readonly string[];
}

/** Checks whether a role name matches the protected system superadmin role. */
export function isSuperadminRole(roleName?: string | null): boolean {
    if (!roleName) return false;
    return roleName === SYSTEM_ROLES.SUPERADMIN || roleName === 'superadmin';
}

/** Checks whether a role name matches the protected external accountant role. */
export function isAccountantRole(roleName?: string | null): boolean {
    if (!roleName) return false;
    return roleName === SYSTEM_ROLES.CONTADOR;
}

/** Checks whether a role object is a protected system role. */
export function isSystemRole(role?: RolePolicySubject | null): boolean {
    if (!role) return false;
    return Boolean(role.is_system)
        || isSuperadminRole(role.name)
        || role.name === SYSTEM_ROLES.ADMIN
        || isAccountantRole(role.name);
}

/** Checks whether a user object carries the protected system superadmin role. */
export function isSuperadminUser(
    user?: { roles?: ReadonlyArray<string | { name?: string | null }> } | null,
): boolean {
    if (!user?.roles || user.roles.length === 0) return false;
    return user.roles.some((r) => isSuperadminRole(typeof r === 'string' ? r : r?.name));
}

/**
 * Single source of truth for role mutability, protection, and UI action permissions
 * across RoleCard, RoleFormDialog, RoleUsersDialog, and UserRolePicker.
 */
export function getRolePolicy(
    role: RolePolicySubject | null | undefined,
    auth: RolePolicyAuth,
    isEditContext = true,
): RolePolicy {
    const isSuperadmin = isEditContext && isSuperadminRole(role?.name);
    const isAccountant = isEditContext && isAccountantRole(role?.name);
    const isSystem = isEditContext && isSystemRole(role);
    const isCallerSuperadmin = auth.hasRole(SYSTEM_ROLES.SUPERADMIN);

    const isReadOnly = isSuperadmin || (isSystem && !isCallerSuperadmin);
    const isNameLocked = isSystem;
    const canEditPerms = auth.hasPermission('permissions.update');
    const canReadPerms = auth.canRead('roles') || auth.canEdit('roles') || auth.canRead('permissions') || canEditPerms;
    const canEditRole = !isSystem && auth.canEdit('roles');
    const canEditSystemRole = isSystem && !isSuperadmin && isCallerSuperadmin && (auth.canEdit('roles') || canEditPerms);
    const canDeleteRole = !isSystem && auth.canDelete('roles');
    const canManageUsers = auth.canEdit('users') && !isSuperadmin;

    return {
        isSuperadmin,
        isAccountant,
        isSystem,
        isCallerSuperadmin,
        isReadOnly,
        isNameLocked,
        canEditRole,
        canEditSystemRole,
        canEditPerms,
        canReadPerms,
        canDeleteRole,
        canManageUsers,
        blockedActions: isAccountant ? ACCOUNTANT_BLOCKED_ACTIONS : [],
    };
}

/**
 * Unified toast + clipboard feedback after resending a user invitation
 * (shared between UsersRolesPage table actions and UserShowPanel).
 */
export function notifyResendInvitationResult(
    email: string,
    res: { emailSent: boolean; inviteUrl: string; emailError?: string | null },
): void {
    const copyAction = {
        label: 'Copiar enlace',
        onClick: () => {
            void copyToClipboard(res.inviteUrl).then((ok) => {
                if (ok) toast.success('Enlace de activación copiado');
            });
        },
    };

    if (res.emailSent) {
        toast.success(`Invitación reenviada a ${email}`, { action: copyAction });
    } else {
        toast.warning(
            `No se pudo entregar el correo (${res.emailError ?? 'error SMTP'}). Copia el enlace manualmente.`,
            { duration: 8000, action: copyAction },
        );
    }
}
