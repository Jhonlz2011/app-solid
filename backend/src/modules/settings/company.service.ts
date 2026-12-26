import { db, withTenantContext } from '../../core/db';
import { companies, organization } from '@app/schema/tables';
import { eq } from '@app/schema';
import { invalidateTenantCache } from '../../core/spa';
import { NotFoundError, DomainError } from '../../core/errors';
import { isHexColor, isSafeAssetUrl } from '@app/schema/utils';
import type { CompanySettingsBodyType } from '@app/schema/backend';
import { publicStorageService } from '../../core/storage';
import { broadcastToTenant } from '../../core/sse/events';
import { RealtimeEvents } from '@app/schema/realtime-events';


/**
 * Standard projection for company branding & fiscal settings.
 * Shared between queries and mutations to ensure DRY and 100% type alignment.
 */
const companyProjection = {
  id: companies.id,
  slug: companies.slug,
  businessName: companies.business_name,
  tradeName: companies.trade_name,
  logoUrl: companies.logo_url,
  primaryColor: companies.primary_color,
  themeColor: companies.theme_color,
  loginBgUrl: companies.login_bg_url,
  ruc: companies.ruc,
  mainAddress: companies.main_address,
  businessType: companies.business_type,
  email: companies.email,
  phone: companies.phone,
  obligadoContabilidad: companies.obligado_contabilidad,
  contribuyenteEspecial: companies.contribuyente_especial,
  agenteRetencion: companies.agente_retencion,
  taxRegimeType: companies.rimpe_type,
  sriEnvironment: companies.sri_environment,
};

/**
 * Strictly-typed partial builder for Drizzle UPDATE.
 * Only writes fields explicitly passed in the request body (skipping undefined).
 * Completely eliminates manual runtime reflection and `any` casting.
 */
function toCompanyUpdateData(data: CompanySettingsBodyType): Partial<typeof companies.$inferInsert> {
  const update: Partial<typeof companies.$inferInsert> = {
    updated_at: new Date(),
  };

  if (data.logoUrl !== undefined) update.logo_url = data.logoUrl;
  if (data.loginBgUrl !== undefined) update.login_bg_url = data.loginBgUrl;
  if (data.primaryColor !== undefined) update.primary_color = data.primaryColor;
  if (data.themeColor !== undefined) update.theme_color = data.themeColor;
  if (data.businessName !== undefined) update.business_name = data.businessName;
  if (data.tradeName !== undefined) update.trade_name = data.tradeName;
  if (data.ruc !== undefined) update.ruc = data.ruc;
  if (data.mainAddress !== undefined) update.main_address = data.mainAddress;
  if (data.businessType !== undefined) update.business_type = data.businessType;
  if (data.email !== undefined) update.email = data.email;
  if (data.phone !== undefined) update.phone = data.phone;
  if (data.obligadoContabilidad !== undefined) update.obligado_contabilidad = data.obligadoContabilidad;
  if (data.contribuyenteEspecial !== undefined) update.contribuyente_especial = data.contribuyenteEspecial;
  if (data.agenteRetencion !== undefined) update.agente_retencion = data.agenteRetencion;
  if (data.taxRegimeType !== undefined) update.rimpe_type = data.taxRegimeType;
  if (data.sriEnvironment !== undefined) update.sri_environment = data.sriEnvironment;

  return update;
}

export const companyService = {
  getBranding: async (companyId: number) => {
    return withTenantContext({ companyId }, async (tx) => {
      const [company] = await tx
        .select(companyProjection)
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1);

      if (!company) {
        throw new NotFoundError('Empresa no encontrada');
      }

      return company;
    });
  },

  updateBranding: async (companyId: number, data: CompanySettingsBodyType) => {
    // Reject unsafe asset URLs or invalid hex colors before persisting
    if (data.primaryColor !== undefined && !isHexColor(data.primaryColor)) {
      throw new DomainError('Color primario inválido (usa formato hexadecimal #RRGGBB)', 400, { code: 'VALIDATION_ERROR' });
    }
    if (data.themeColor !== undefined && !isHexColor(data.themeColor)) {
      throw new DomainError('Color secundario inválido (usa formato hexadecimal #RRGGBB)', 400, { code: 'VALIDATION_ERROR' });
    }
    if (data.logoUrl !== undefined && data.logoUrl !== null && !isSafeAssetUrl(data.logoUrl)) {
      throw new DomainError('URL de logo inválida o no permitida', 400, { code: 'VALIDATION_ERROR' });
    }
    if (data.loginBgUrl !== undefined && data.loginBgUrl !== null && !isSafeAssetUrl(data.loginBgUrl)) {
      throw new DomainError('URL de fondo inválida o no permitida', 400, { code: 'VALIDATION_ERROR' });
    }

    // Fetch current image URLs for deferred delete comparison and organizationId/names for sync
    const { currentCompany, updated } = await withTenantContext({ companyId }, async (tx) => {
      const [existing] = await tx
        .select({
          slug: companies.slug,
          logoUrl: companies.logo_url,
          loginBgUrl: companies.login_bg_url,
          organizationId: companies.organization_id,
          tradeName: companies.trade_name,
          businessName: companies.business_name,
        })
        .from(companies)
        .where(eq(companies.id, companyId))
        .limit(1);

      if (!existing) {
        throw new NotFoundError('Empresa no encontrada');
      }

      const [updatedCompany] = await tx
        .update(companies)
        .set(toCompanyUpdateData(data))
        .where(eq(companies.id, companyId))
        .returning(companyProjection);

      if (!updatedCompany) {
        throw new NotFoundError('Empresa no encontrada para actualizar');
      }

      // Sincronización atómica con Better-Auth:
      // organization.name DEBE coincidir con Nombre Comercial (trade_name).
      // Si no existe trade_name, fallback a Razón Social (business_name).
      if (existing.organizationId) {
        const orgUpdateData: Partial<typeof organization.$inferInsert> = {};

        if (data.tradeName !== undefined || data.businessName !== undefined) {
          const effectiveTradeName = data.tradeName !== undefined ? data.tradeName : existing.tradeName;
          const effectiveBusinessName = data.businessName !== undefined ? data.businessName : existing.businessName;

          orgUpdateData.name = (effectiveTradeName && effectiveTradeName.trim().length > 0)
            ? effectiveTradeName.trim()
            : (effectiveBusinessName || updatedCompany.businessName);
        }

        if (data.logoUrl !== undefined) {
          orgUpdateData.logo = data.logoUrl;
        }

        if (Object.keys(orgUpdateData).length > 0) {
          await tx
            .update(organization)
            .set(orgUpdateData)
            .where(eq(organization.id, existing.organizationId));
        }
      }

      return { currentCompany: existing, updated: updatedCompany };
    });

    // Deferred delete: clean up old R2 WebP when removed (null) OR replaced with a different URL.
    const tenantPrefix = currentCompany.slug ? `t/${currentCompany.slug}/` : undefined;
    if (
      tenantPrefix &&
      currentCompany.logoUrl &&
      data.logoUrl !== undefined &&
      data.logoUrl !== currentCompany.logoUrl
    ) {
      publicStorageService.deleteObject(currentCompany.logoUrl, { expectedPrefix: tenantPrefix }).catch((err) =>
        console.warn('[R2] Deferred logo delete failed:', err)
      );
    }

    if (
      tenantPrefix &&
      currentCompany.loginBgUrl &&
      data.loginBgUrl !== undefined &&
      data.loginBgUrl !== currentCompany.loginBgUrl
    ) {
      publicStorageService.deleteObject(currentCompany.loginBgUrl, { expectedPrefix: tenantPrefix }).catch((err) =>
        console.warn('[R2] Deferred login-bg delete failed:', err)
      );
    }

    // Invalidate backend SPA cache for this tenant
    if (updated.slug) {
      invalidateTenantCache(updated.slug);
    }

    broadcastToTenant(companyId, RealtimeEvents.COMPANY.BRANDING_UPDATED, updated);

    return updated;
  },
};
