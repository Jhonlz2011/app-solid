import { Elysia } from 'elysia';
import { tenantGuard } from '../../plugins/tenant-guard';
import { mfaStepUp } from '../../plugins/mfa-step-up';
import { rbac } from '../../plugins/rbac';
import { companyService } from './company.service';
import { publicStorageService } from '../../core/storage';
import { canUploadStorageBytes, recordTenantStorageDelta } from '../saas/entitlements.service';
import { DomainError } from '../../core/errors';

import {
    CompanySettingsBodySchema,
    UploadLogoBodySchema,
    UploadLoginBgBodySchema,
} from '@app/schema/backend';
import { withTenantContext } from '../../core/db';
import { companies } from '@app/schema/tables';
import { eq } from '@app/schema';

/**
 * Helper to resolve company slug from ID.
 * Only used by upload routes that need the slug for R2 key paths.
 */
const resolveCompanySlug = async (companyId: number): Promise<string | null> => {
  return withTenantContext({ companyId }, async (tx) => {
    const [company] = await tx.select({ slug: companies.slug })
      .from(companies).where(eq(companies.id, companyId)).limit(1);
    return company?.slug ?? null;
  });
};

export const companyRoutes = new Elysia({ prefix: '/settings/company', tags: ['Settings'] })
  .use(tenantGuard)
  .use(mfaStepUp)
  .use(rbac)
  // GET and PATCH don't need slug — removed derive() to save 1 SELECT per request
  .get('/', async ({ currentCompanyId }) => {
    return await companyService.getBranding(currentCompanyId);
  }, {
    permission: 'config.read',
  })
  .patch('/', async ({ currentCompanyId, body }) => {
    return await companyService.updateBranding(currentCompanyId, body);
  }, {
    body: CompanySettingsBodySchema,
    permission: 'config.update',
  })
  // Upload routes resolve slug on-demand (only when needed for R2 key paths)
  .post('/upload-logo', async ({ currentCompanyId, body, set }) => {
    const companySlug = await resolveCompanySlug(currentCompanyId);
    if (!companySlug) { set.status = 404; return { message: 'Empresa no encontrada' }; }

    const arrayBuffer = await body.file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const quota = await canUploadStorageBytes(currentCompanyId, buffer.length);
    if (!quota.allowed) {
      throw new DomainError(quota.reason || 'Espacio de almacenamiento insuficiente.', 403, { code: 'PLAN_LIMIT_EXCEEDED' });
    }

    let uploadedBytes = 0;
    const logoUrl = await publicStorageService.optimizeAndUploadLogo({
      slug: companySlug,
      rawFileBuffer: buffer,
      onUploadedBytes: (bytes) => { uploadedBytes = bytes; },
    });

    if (uploadedBytes > 0) {
      recordTenantStorageDelta(currentCompanyId, uploadedBytes).catch((err) =>
        console.warn('[SaaS] Failed to record logo storage delta:', err)
      );
    }

    return { url: logoUrl };
  }, {
    body: UploadLogoBodySchema,
    permission: 'config.update',
  })
  .post('/upload-bg', async ({ currentCompanyId, body, set }) => {
    const companySlug = await resolveCompanySlug(currentCompanyId);
    if (!companySlug) { set.status = 404; return { message: 'Empresa no encontrada' }; }

    const arrayBuffer = await body.file.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    const quota = await canUploadStorageBytes(currentCompanyId, buffer.length);
    if (!quota.allowed) {
      throw new DomainError(quota.reason || 'Espacio de almacenamiento insuficiente.', 403, { code: 'PLAN_LIMIT_EXCEEDED' });
    }

    let crop: { left: number; top: number; width: number; height: number } | undefined;
    let transforms: { rotate?: number; flipX?: boolean; flipY?: boolean } | undefined;
    
    if (body.cropX != null && body.cropY != null && body.cropWidth != null && body.cropHeight != null) {
      crop = {
        left: Math.round(body.cropX),
        top: Math.round(body.cropY),
        width: Math.round(body.cropWidth),
        height: Math.round(body.cropHeight),
      };
    }

    if (body.cropRotate || body.cropFlipX || body.cropFlipY) {
      transforms = {
        rotate: body.cropRotate ? Math.round(body.cropRotate) : undefined,
        flipX: body.cropFlipX ?? undefined,
        flipY: body.cropFlipY ?? undefined,
      };
    }

    let uploadedBytes = 0;
    const bgUrl = await publicStorageService.optimizeAndUploadLoginBg({
      slug: companySlug,
      rawFileBuffer: buffer,
      crop,
      transforms,
      onUploadedBytes: (bytes) => { uploadedBytes = bytes; },
    });

    if (uploadedBytes > 0) {
      recordTenantStorageDelta(currentCompanyId, uploadedBytes).catch((err) =>
        console.warn('[SaaS] Failed to record login-bg storage delta:', err)
      );
    }

    return { url: bgUrl };
  }, {
    body: UploadLoginBgBodySchema,
    permission: 'config.update',
  });
