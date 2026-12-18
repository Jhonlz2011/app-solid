import { SYSTEM_ROLES } from '@app/schema/enums';

/** Checks whether a role name matches the protected system superadmin role. */
export function isSuperadminRole(roleName?: string | null): boolean {
    if (!roleName) return false;
    return roleName === SYSTEM_ROLES.SUPERADMIN || roleName === 'superadmin';
}

/** Checks whether a user object carries the protected system superadmin role. */
export function isSuperadminUser(
    user?: { roles?: ReadonlyArray<string | { name?: string | null }> } | null,
): boolean {
    if (!user?.roles || user.roles.length === 0) return false;
    return user.roles.some((r) => isSuperadminRole(typeof r === 'string' ? r : r?.name));
}
