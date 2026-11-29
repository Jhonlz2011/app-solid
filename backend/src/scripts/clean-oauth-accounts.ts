/**
 * One-shot script to delete legacy unencrypted OAuth accounts (`provider_id <> 'credential'`)
 * before running production traffic with Better Auth `account.encryptOAuthTokens: true`.
 *
 * Run ONCE inside the Coolify backend container:
 *   bun run src/scripts/clean-oauth-accounts.ts
 */
import postgres from 'postgres';
import { resolveDatabaseSslMode, toPostgresSslOption } from '../core/db/postgres-options';

async function main() {
  const databaseUrl = process.env.ADMIN_DATABASE_URL || process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('❌ DATABASE_URL / ADMIN_DATABASE_URL is not configured');
    process.exit(1);
  }

  const sslMode = resolveDatabaseSslMode(
    process.env.ADMIN_DATABASE_SSL_MODE || process.env.DATABASE_SSL_MODE,
  );
  const sql = postgres(databaseUrl, {
    max: 1,
    connect_timeout: 10,
    ssl: toPostgresSslOption(sslMode),
  });

  try {
    const [{ count }] = await sql<[{ count: string }]>`
      SELECT count(*)::text AS count FROM "account" WHERE provider_id <> 'credential'
    `;
    const total = Number(count);
    console.log(`ℹ️ Found ${total} non-credential OAuth account row(s) in "account".`);

    if (total === 0) {
      console.log('✅ Nothing to delete.');
      return;
    }

    const deleted = await sql`
      DELETE FROM "account" WHERE provider_id <> 'credential' RETURNING id, provider_id, user_id
    `;
    console.log(`✅ Deleted ${deleted.length} legacy OAuth account row(s).`);
  } finally {
    await sql.end({ timeout: 5 });
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('❌ Failed to clean legacy OAuth accounts:', err);
    process.exit(1);
  });
}
