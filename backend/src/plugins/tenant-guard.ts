import { Elysia } from 'elysia';
import { authGuard } from './auth-guard';
import { ForbiddenError } from '../core/errors';

/**
 * Tenant Guard Plugin
 * Ensures the request has a valid authenticated session AND an active resolved company.
 * Narrows `currentCompanyId` from `number | null` to `number`.
 * Uses `.as('scoped')` to lift both `authGuard` and `tenantGuard` derivations to the mounting router.
 */
export const tenantGuard = new Elysia({ name: 'tenant-guard' })
  .use(authGuard)
  .derive(({ currentCompanyId, membershipStatus, set }) => {
    if (!currentCompanyId || membershipStatus !== 'ACTIVE') {
      set.status = 403;
      throw new ForbiddenError('Se requiere una membresía activa en una empresa');
    }
    return {
      currentCompanyId: currentCompanyId as number,
    };
  })
  .as('scoped');
