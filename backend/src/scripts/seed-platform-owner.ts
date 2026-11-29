/**
 * One-shot idempotent script to provision the SINGLE platform-owner user & organization
 * with ALL RBAC permissions (`superadmin`, priority 100), `emailVerified: true`,
 * and the hidden infinite plan (`platform_unlimited`, is_active = false in catalog).
 *
 * Credentials are read EXCLUSIVELY from environment variables (NEVER hardcoded in Git).
 *
 * Run inside the Coolify backend container AFTER `bun run db:seed`:
 *   bun run src/scripts/seed-platform-owner.ts
 */
import { eq, sql } from '@app/schema';
import {
  account,
  companies,
  entities,
  member,
  organization,
  saasPlans,
  saasTenantSubscriptions,
  sriEstablishments,
  user,
} from '@app/schema/tables';
import { normalizeTenantSlug } from '@app/schema/utils';
import { adminDb, closeDatabaseConnections } from '../core/db';
import { disconnectRedis } from '../core/cache/redis';
import { hashPassword } from '../core/security';
import {
  seedCompanyRBAC,
  seedCompanySubscription,
  seedCompanyUOMs,
  seedCompanyVirtualLocations,
  seedCompanyWarehouse,
} from '../modules/auth/provisioning.service';

function requireEnv(name: string): string {
  const val = process.env[name]?.trim();
  if (!val) {
    throw new Error(`Falta la variable de entorno obligatoria: ${name}`);
  }
  return val;
}

async function main() {
  const rawEmail = requireEnv('PLATFORM_OWNER_EMAIL').toLowerCase();
  const password = requireEnv('PLATFORM_OWNER_PASSWORD');
  const fullName = requireEnv('PLATFORM_OWNER_NAME');
  const rawUsername = requireEnv('PLATFORM_OWNER_USERNAME').toLowerCase();
  const cedula = requireEnv('PLATFORM_OWNER_CEDULA');
  const rawSlug = requireEnv('PLATFORM_OWNER_SLUG');
  const ruc = requireEnv('PLATFORM_OWNER_RUC');
  const companyName = requireEnv('PLATFORM_OWNER_COMPANY_NAME');
  const tradeName = process.env.PLATFORM_OWNER_TRADE_NAME?.trim() || companyName;
  const phone = process.env.PLATFORM_OWNER_PHONE?.trim() || null;
  const mainAddress = process.env.PLATFORM_OWNER_ADDRESS?.trim() || 'Ecuador';

  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
    throw new Error('PLATFORM_OWNER_EMAIL no tiene un formato de correo válido');
  }
  if (password.length < 8) {
    throw new Error('PLATFORM_OWNER_PASSWORD debe tener al menos 8 caracteres');
  }
  if (!/^[a-z0-9._-]{3,30}$/.test(rawUsername)) {
    throw new Error('PLATFORM_OWNER_USERNAME debe tener 3–30 caracteres (a-z, 0-9, ., _, -)');
  }
  if (!/^\d{10}$/.test(cedula)) {
    throw new Error('PLATFORM_OWNER_CEDULA debe tener exactamente 10 dígitos numéricos');
  }
  if (!/^\d{13}$/.test(ruc)) {
    throw new Error('PLATFORM_OWNER_RUC debe tener exactamente 13 dígitos numéricos');
  }

  const slug = normalizeTenantSlug(rawSlug);
  if (!slug) {
    throw new Error(`PLATFORM_OWNER_SLUG ("${rawSlug}") es inválido o está reservado`);
  }

  // 1. Verify catalog plan `platform_unlimited` has been seeded
  const [unlimitedPlan] = await adminDb
    .select({ id: saasPlans.id, isActive: saasPlans.is_active })
    .from(saasPlans)
    .where(eq(saasPlans.id, 'platform_unlimited'))
    .limit(1);

  if (!unlimitedPlan) {
    throw new Error(
      'El plan interno "platform_unlimited" no existe todavía en saas_plans. Ejecuta primero: bun run db:seed',
    );
  }

  // 2. Enforce strict single-owner guarantee at script level (no extra DB unique index required)
  const [existingUnlimitedSub] = await adminDb
    .select({
      companyId: saasTenantSubscriptions.company_id,
      slug: companies.slug,
      businessName: companies.business_name,
    })
    .from(saasTenantSubscriptions)
    .innerJoin(companies, eq(companies.id, saasTenantSubscriptions.company_id))
    .where(eq(saasTenantSubscriptions.plan_id, 'platform_unlimited'))
    .limit(1);

  if (existingUnlimitedSub) {
    console.log(
      `ℹ️ Ya existe la única organización maestra con plan "platform_unlimited": "${existingUnlimitedSub.businessName}" (slug: ${existingUnlimitedSub.slug}, company_id: ${existingUnlimitedSub.companyId}). No se creó ningún duplicado.`,
    );
    return;
  }

  // 3. Guard against email / username / slug / RUC collisions
  const [[existingEmail], [existingUsername], [existingSlug], [existingRuc]] = await Promise.all([
    adminDb.select({ id: user.id }).from(user).where(eq(user.email, rawEmail)).limit(1),
    adminDb.select({ id: user.id }).from(user).where(eq(user.username, rawUsername)).limit(1),
    adminDb.select({ id: companies.id }).from(companies).where(eq(companies.slug, slug)).limit(1),
    adminDb.select({ id: companies.id }).from(companies).where(eq(companies.ruc, ruc)).limit(1),
  ]);

  if (existingEmail) throw new Error(`Ya existe un usuario con correo ${rawEmail}`);
  if (existingUsername) throw new Error(`Ya existe un usuario con username ${rawUsername}`);
  if (existingSlug) throw new Error(`Ya existe una empresa con slug ${slug}`);
  if (existingRuc) throw new Error(`Ya existe una empresa con RUC ${ruc}`);

  const passwordHash = await hashPassword(password);

  const created = await adminDb.transaction(async (tx) => {
    const userId = Bun.randomUUIDv7();
    const orgId = Bun.randomUUIDv7();
    const now = new Date();

    // A. Create verified user (emailVerified: true!)
    await tx.insert(user).values({
      id: userId,
      name: fullName,
      email: rawEmail,
      emailVerified: true,
      username: rawUsername,
      displayUsername: fullName,
      is_active: true,
      must_change_password: false,
      twoFactorEnabled: false,
      createdAt: now,
      updatedAt: now,
    });

    // B. Create credential account (Better Auth Argon2id password)
    await tx.insert(account).values({
      id: Bun.randomUUIDv7(),
      accountId: userId,
      providerId: 'credential',
      userId,
      password: passwordHash,
      createdAt: now,
      updatedAt: now,
    });

    // C. Create Better Auth Organization
    await tx.insert(organization).values({
      id: orgId,
      name: tradeName,
      slug,
      createdAt: now,
    });

    // D. Create Company
    const [company] = await tx
      .insert(companies)
      .values({
        organization_id: orgId,
        slug,
        ruc,
        business_name: companyName,
        trade_name: tradeName,
        main_address: mainAddress,
        business_type: 'COMERCIO',
        obligado_contabilidad: true,
        rimpe_type: 'GENERAL',
        is_active: true,
      })
      .returning();

    // E. Link denormalized user.company_id & set RLS context for tenant-scoped seed inserts
    await tx.update(user).set({ company_id: company.id }).where(eq(user.id, userId));
    await tx.execute(sql`SELECT set_config('app.current_company_id', ${company.id.toString()}, true)`);

    // F. Default SRI establishment + Consumidor Final + Owner Entity
    await tx.insert(sriEstablishments).values({
      company_id: company.id,
      code: '001',
      name: 'Matriz',
      address: mainAddress,
      emission_points: ['001'],
    });

    await tx.insert(entities).values({
      company_id: company.id,
      tax_id: '9999999999999',
      tax_id_type: 'CONSUMIDOR_FINAL',
      person_type: 'NATURAL',
      business_name: 'CONSUMIDOR FINAL',
      is_client: true,
      is_system: true,
    });

    const [ownerEntity] = await tx
      .insert(entities)
      .values({
        company_id: company.id,
        tax_id: cedula,
        tax_id_type: 'CEDULA',
        person_type: 'NATURAL',
        business_name: fullName,
        phone,
        email_billing: rawEmail,
        is_employee: true,
        tax_regime_type: 'GENERAL',
      })
      .returning();

    // G. Active Owner membership
    await tx.insert(member).values({
      id: Bun.randomUUIDv7(),
      organizationId: orgId,
      userId,
      role: 'owner',
      status: 'ACTIVE',
      entityId: ownerEntity.id,
      createdAt: now,
    });

    // H. Seed ALL RBAC permissions (superadmin, priority 100) + Infinite Perpetual Subscription + UOMs/Warehouse
    // Note: payment_method_type MUST be null (not 'FREE') for plan_id <> 'free' per CHECK constraint
    // `saas_tenant_subscriptions_plan_payment_check`.
    await seedCompanyRBAC(tx, company.id, userId, 'platform_unlimited');
    await seedCompanySubscription(tx, company.id, 'platform_unlimited', 'ACTIVE', null, null);
    await seedCompanyUOMs(tx, company.id);
    await seedCompanyVirtualLocations(tx, company.id);
    await seedCompanyWarehouse(tx, company.id, mainAddress, ownerEntity.id);

    return { userId, orgId, companyId: company.id, slug: company.slug };
  });

  console.log('✅ Organización maestra y usuario propietario creados con éxito:');
  console.log(`   Usuario:       ${fullName} (@${rawUsername} · ${rawEmail}) [emailVerified=true]`);
  console.log(`   Organización:  ${companyName} (slug: ${created.slug} · company_id: ${created.companyId})`);
  console.log(`   Plan:          platform_unlimited (ACTIVE, sin expiración, todas las cuotas = -1, todos los módulos = true)`);
  console.log(`   Rol RBAC:      superadmin (prioridad 100, todos los permisos del sistema)`);
  console.log(`   Acceso:        https://${created.slug}.zelys.app/login o https://in.zelys.app/login`);
}

function formatErrorWithCause(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  const parts = [err.message];
  let current: unknown = (err as { cause?: unknown }).cause;
  for (let depth = 0; depth < 6 && current && typeof current === 'object'; depth++) {
    const pg = current as { code?: string; constraint_name?: string; detail?: string; message?: string; cause?: unknown };
    const meta = [pg.code, pg.constraint_name, pg.message, pg.detail].filter(Boolean).join(' | ');
    if (meta) parts.push(`↳ ${meta}`);
    current = pg.cause;
  }
  return parts.join('\n   ');
}

main()
  .catch((err) => {
    console.error('❌ Error creando usuario propietario maestro:', formatErrorWithCause(err));
    process.exitCode = 1;
  })
  .finally(async () => {
    await Promise.allSettled([disconnectRedis(), closeDatabaseConnections()]);
  });
