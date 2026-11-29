/**
 * Surgical reset script for `dbZelys`:
 * Deletes ONLY users, sessions, accounts, organizations, companies, tenant provisioning,
 * audit/email logs, and tenant operational tables — while PRESERVING 100% of:
 *   - Global SaaS catalogs (`saas_features`, `saas_plans`, `saas_plan_features`, `saas_addons`, `saas_document_packages`)
 *   - Global RBAC & Navigation catalogs (`auth_permissions`, `auth_menu_items`)
 *   - Global system UOMs (`uom WHERE company_id IS NULL`) — never runs `TRUNCATE companies CASCADE`!
 *   - Drizzle migrations (`drizzle.__drizzle_migrations`)
 *   - Separate reference DB (`REF_DATABASE_URL` / `dbReferences`: SRI, GeoNames, Shopify taxonomy)
 *
 * Usage inside the Coolify backend container:
 *   1. Dry-run (default, read-only):
 *        bun run src/scripts/reset-db-zelys.ts
 *   2. Execute cleanup (+ Redis FLUSHDB):
 *        bun run src/scripts/reset-db-zelys.ts --confirm
 *   3. Execute cleanup without flushing Redis:
 *        bun run src/scripts/reset-db-zelys.ts --confirm --keep-redis
 */
import postgres from 'postgres';
import { resolveDatabaseSslMode, toPostgresSslOption } from '../core/db/postgres-options';
import { redis, disconnectRedis } from '../core/cache/redis';

const PROTECTED_BASE_TABLES = new Set([
  'saas_features',
  'saas_plans',
  'saas_plan_features',
  'saas_addons',
  'saas_document_packages',
  'auth_permissions',
  'auth_menu_items',
  // `uom` contains BOTH global rows (company_id IS NULL) and tenant rows (company_id IS NOT NULL).
  // Handled explicitly via DELETE WHERE company_id IS NOT NULL!
  'uom',
  // `companies` is deleted via DELETE after child tables & tenant UOMs are cleared so PostgreSQL
  // never cascades a TRUNCATE into `uom` global system rows.
  'companies',
]);

function quoteIdent(ident: string): string {
  return `"${ident.replace(/"/g, '""')}"`;
}

async function getSummary(sql: postgres.Sql) {
  const safeCount = async (query: string) => {
    try {
      const rows = await sql.unsafe<Array<{ count: string }>>(query);
      return Number(rows[0]?.count ?? 0);
    } catch {
      return 0;
    }
  };

  const [
    usersCount,
    sessionsCount,
    accountsCount,
    orgsCount,
    membersCount,
    companiesCount,
    tenantUomsCount,
    globalUomsCount,
    plansCount,
    permissionsCount,
    menusCount,
    auditLogsCount,
    emailLogsCount,
  ] = await Promise.all([
    safeCount('SELECT count(*)::text AS count FROM "user"'),
    safeCount('SELECT count(*)::text AS count FROM "session"'),
    safeCount('SELECT count(*)::text AS count FROM "account"'),
    safeCount('SELECT count(*)::text AS count FROM "organization"'),
    safeCount('SELECT count(*)::text AS count FROM "member"'),
    safeCount('SELECT count(*)::text AS count FROM "companies"'),
    safeCount('SELECT count(*)::text AS count FROM "uom" WHERE company_id IS NOT NULL'),
    safeCount('SELECT count(*)::text AS count FROM "uom" WHERE company_id IS NULL'),
    safeCount('SELECT count(*)::text AS count FROM "saas_plans"'),
    safeCount('SELECT count(*)::text AS count FROM "auth_permissions"'),
    safeCount('SELECT count(*)::text AS count FROM "auth_menu_items"'),
    safeCount('SELECT count(*)::text AS count FROM "audit_logs"'),
    safeCount('SELECT count(*)::text AS count FROM "email_logs"'),
  ]);

  return {
    usersCount,
    sessionsCount,
    accountsCount,
    orgsCount,
    membersCount,
    companiesCount,
    tenantUomsCount,
    globalUomsCount,
    plansCount,
    permissionsCount,
    menusCount,
    auditLogsCount,
    emailLogsCount,
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const confirmed = args.has('--confirm');
  const keepRedis = args.has('--keep-redis');

  const databaseUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('❌ ADMIN_DATABASE_URL / DATABASE_URL no está configurada.');
    process.exit(1);
  }

  const sslMode = resolveDatabaseSslMode(
    process.env.ADMIN_DATABASE_SSL_MODE || process.env.DATABASE_SSL_MODE,
  );
  const sql = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 15,
    ssl: toPostgresSslOption(sslMode),
    onnotice: () => {},
  });

  try {
    const before = await getSummary(sql);

    // Discover all public tables dynamically (excluding child partitions like audit_logs_2026_11,
    // which are truncated automatically when parent `audit_logs` is truncated)
    const tableRows = await sql<Array<{ tablename: string }>>`
      SELECT c.relname AS tablename
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relkind IN ('r', 'p')
        AND NOT c.relispartition
      ORDER BY c.relname
    `;

    const tablesToTruncate = tableRows
      .map((r) => r.tablename)
      .filter((name) => !PROTECTED_BASE_TABLES.has(name));

    console.log('📊 Estado actual de dbZelys:');
    console.log(`   [SE LIMPIAN]    user=${before.usersCount}, session=${before.sessionsCount}, account=${before.accountsCount}, organization=${before.orgsCount}, member=${before.membersCount}, companies=${before.companiesCount}`);
    console.log(`   [SE LIMPIAN]    uom(tenant)=${before.tenantUomsCount}, audit_logs=${before.auditLogsCount}, email_logs=${before.emailLogsCount} (+ ${tablesToTruncate.length} tablas operativas/auth)`);
    console.log(`   [SE PRESERVAN]  saas_plans=${before.plansCount}, auth_permissions=${before.permissionsCount}, auth_menu_items=${before.menusCount}, uom(globales)=${before.globalUomsCount}`);

    if (!confirmed) {
      console.log('\n🟡 Modo DRY-RUN (ningún dato fue modificado).');
      console.log('👉 Para ejecutar la limpieza real + limpiar Redis, corre:');
      console.log('   bun run src/scripts/reset-db-zelys.ts --confirm');
      return;
    }

    console.log('\n⏳ Ejecutando limpieza quirúrgica en transacción atómica...');

    await sql.begin(async (tx) => {
      // 1. Delete ONLY tenant-scoped UOMs (preserve global system UOMs where company_id IS NULL)
      await tx.unsafe('DELETE FROM "uom" WHERE company_id IS NOT NULL');

      // 2. Truncate all tenant/auth/log tables EXCEPT `companies`, `uom` and the 7 base catalogs.
      //    Note: TRUNCATE ... CASCADE never cascades UP to referenced parent tables (`uom`, `companies`, `saas_plans`).
      if (tablesToTruncate.length > 0) {
        const quotedList = tablesToTruncate.map(quoteIdent).join(', ');
        await tx.unsafe(`TRUNCATE TABLE ${quotedList} RESTART IDENTITY CASCADE`);
      }

      // 3. Delete all companies and reset identity sequence cleanly (zero impact on global UOM rows)
      await tx.unsafe('DELETE FROM "companies"');
      await tx.unsafe(`
        DO $$
        DECLARE seq_name text;
        BEGIN
          seq_name := pg_get_serial_sequence('public.companies', 'id');
          IF seq_name IS NOT NULL THEN
            EXECUTE format('SELECT setval(%L, 1, false)', seq_name);
          END IF;
        END $$;
      `);
    });

    const after = await getSummary(sql);

    if (
      after.plansCount !== before.plansCount ||
      after.permissionsCount !== before.permissionsCount ||
      after.menusCount !== before.menusCount ||
      after.globalUomsCount !== before.globalUomsCount
    ) {
      throw new Error('Verificación post-limpieza falló: los catálogos globales cambiaron inesperadamente');
    }

    console.log('✅ PostgreSQL dbZelys limpiada correctamente:');
    console.log(`   Usuarios/Orgs/Empresas: user=${after.usersCount}, organization=${after.orgsCount}, companies=${after.companiesCount}, uom(tenant)=${after.tenantUomsCount}`);
    console.log(`   Catálogos intactos:     saas_plans=${after.plansCount}, auth_permissions=${after.permissionsCount}, auth_menu_items=${after.menusCount}, uom(globales)=${after.globalUomsCount}`);

    if (!keepRedis) {
      try {
        await redis.send('FLUSHDB', []);
        console.log('✅ Redis FLUSHDB ejecutado (sesiones, slugs y cachés RBAC purgados).');
      } catch (redisErr) {
        console.warn('⚠️ No se pudo ejecutar FLUSHDB en Redis (verifica REDIS_URL):', redisErr);
      }
    } else {
      console.log('ℹ️ Redis conservado (--keep-redis).');
    }
  } finally {
    await Promise.allSettled([sql.end({ timeout: 5 }), disconnectRedis()]);
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('❌ Error limpiando dbZelys:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
