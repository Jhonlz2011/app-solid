import { Elysia } from 'elysia';
import { DomainError, ForbiddenError, UnauthorizedError } from '../core/errors';
import { type PermissionSlug, type RbacModule, SYSTEM_ROLES } from '@app/schema/enums';
import { resolveAllowedModulesFromFeatures } from '@app/schema/backend';
import { getTenantEntitlements, hasUsableSubscription } from '../modules/saas/entitlements.service';

export type RbacPermissionConfig =
  | PermissionSlug
  | PermissionSlug[]
  | {
    slug: PermissionSlug | PermissionSlug[];
    allowWhenBillingBlocked?: boolean;
  };

/**
 * RBAC macro plugin — enforces tenant subscription usability, plan module entitlements,
 * and per-user permissions using context already resolved by authGuard.derive().
 *
 * Uses Elysia 1.4 declarative macro syntax + named deduplication + scoped encapsulation.
 * Only `superadmin` bypasses user-level permission checks, but NEVER bypasses
 * tenant subscription status or plan module boundaries.
 */
export const rbac = new Elysia({ name: 'rbac' })
  .macro({
    permission(config: RbacPermissionConfig) {
      const rawSlugs = typeof config === 'string' || Array.isArray(config) ? config : config.slug;
      const slugs = Array.isArray(rawSlugs) ? rawSlugs : [rawSlugs];
      const allowWhenBillingBlocked = typeof config === 'string' || Array.isArray(config)
        ? false
        : Boolean(config.allowWhenBillingBlocked);
      const moduleNames = [...new Set(slugs.map((s) => s.split('.')[0] as RbacModule))];

      return {
        async beforeHandle(ctx: Record<string, unknown>) {
          const {
            currentUserId,
            currentCompanyId,
            currentRoles,
            currentPermissions,
            mustChangePassword,
          } = ctx as {
            currentUserId?: string | number;
            currentCompanyId?: number | null;
            currentRoles?: string[];
            currentPermissions?: string[];
            mustChangePassword?: boolean;
          };

          if (!currentUserId) {
            throw new UnauthorizedError('Usuario no autenticado');
          }
          if (mustChangePassword) {
            throw new DomainError(
              'Debes actualizar tu contraseña temporal antes de continuar.',
              403,
              { code: 'PASSWORD_CHANGE_REQUIRED' },
            );
          }

          if (currentCompanyId) {
            const entitlements = await getTenantEntitlements(currentCompanyId);
            if (!allowWhenBillingBlocked && !hasUsableSubscription(entitlements)) {
              throw new DomainError(
                'La suscripción de la empresa requiere regularización para continuar.',
                403,
                { code: 'SUBSCRIPTION_BLOCKED' },
              );
            }

            const allowedModules = resolveAllowedModulesFromFeatures(entitlements.features);
            if (!moduleNames.some((mod) => allowedModules.has(mod))) {
              throw new DomainError(
                `El módulo '${moduleNames[0]}' no está incluido en tu plan actual.`,
                403,
                { code: 'FEATURE_NOT_IN_PLAN' },
              );
            }
          }

          // Only superadmin bypasses user-level RBAC — admin requires explicit permissions
          if (currentRoles?.includes(SYSTEM_ROLES.SUPERADMIN)) {
            return;
          }
          if (!slugs.some((slug) => currentPermissions?.includes(slug))) {
            throw new ForbiddenError(`Permiso denegado: ${slugs.join(' | ')}`);
          }
        },
      };
    },
  })
  .as('scoped');
