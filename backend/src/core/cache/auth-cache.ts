import { and, eq } from '@app/schema';
import { authUsers, companies, member } from '@app/schema/tables';
import { adminDb } from '../db';
import { redis } from './redis';

const MEMBERSHIP_TTL_SECONDS = 60;
const MEMBERSHIP_NEGATIVE_TTL_SECONDS = 30;
const USER_FLAGS_TTL_SECONDS = 60;
const ORG_COMPANY_MAPPING_TTL_SECONDS = 3600;
const NEGATIVE_SENTINEL = '__NONE__';

export type MembershipStatusValue = 'ACTIVE' | 'PENDING' | 'SUSPENDED' | 'REMOVED';

export interface CachedMembership {
  status: MembershipStatusValue;
  entityId: string | null;
}

export interface CachedUserSecurityFlags {
  isActive: boolean;
  emailVerified: boolean;
  mustChangePassword: boolean;
  twoFactorEnabled: boolean;
}

function membershipKey(organizationId: string, userId: string): string {
  return `auth:member:${organizationId}:${userId}`;
}

function userFlagsKey(userId: string): string {
  return `auth:user_flags:${userId}`;
}

function orgToCompanyKey(organizationId: string): string {
  return `org_to_company:${organizationId}`;
}

function companyToOrgKey(companyId: number): string {
  return `company_to_org:${companyId}`;
}

/**
 * Resolves membership status for (organizationId, userId) via O(1) Redis cache (60s TTL),
 * invalidated immediately via UNLINK on every membership mutation.
 * Falls back transparently to PostgreSQL on cache miss or Redis unavailability.
 */
export async function getCachedMembership(
  organizationId: string,
  userId: string,
): Promise<CachedMembership | null> {
  const key = membershipKey(organizationId, userId);

  try {
    const cached = await redis.get(key);
    if (cached === NEGATIVE_SENTINEL) return null;
    if (cached) {
      return JSON.parse(cached) as CachedMembership;
    }
  } catch {
    /* Redis unavailable — fall back to Postgres */
  }

  const [row] = await adminDb
    .select({
      status: member.status,
      entityId: member.entityId,
    })
    .from(member)
    .where(and(
      eq(member.organizationId, organizationId),
      eq(member.userId, userId),
    ))
    .limit(1);

  if (!row) {
    redis.set(key, NEGATIVE_SENTINEL, 'EX', MEMBERSHIP_NEGATIVE_TTL_SECONDS).catch(() => {});
    return null;
  }

  const value: CachedMembership = {
    status: row.status as MembershipStatusValue,
    entityId: row.entityId ?? null,
  };
  redis.set(key, JSON.stringify(value), 'EX', MEMBERSHIP_TTL_SECONDS).catch(() => {});
  return value;
}

/** O(1) batch invalidation of membership cache entries (zero SCAN). */
export async function invalidateMembershipCache(
  organizationId: string,
  userIds: string | string[],
): Promise<void> {
  const ids = Array.isArray(userIds) ? userIds : [userIds];
  if (ids.length === 0) return;

  try {
    const keys = ids.map((id) => membershipKey(organizationId, id));
    await redis.unlink(...keys);
  } catch {
    /* Redis best effort */
  }
}

/**
 * Resolves live user security flags (isActive, emailVerified, mustChangePassword, twoFactorEnabled)
 * from Redis (60s TTL) with O(1) invalidation on mutations, eliminating PG queries in authGuard & mfaStepUp.
 */
export async function getCachedUserSecurityFlags(
  userId: string,
): Promise<CachedUserSecurityFlags | null> {
  const key = userFlagsKey(userId);

  try {
    const cached = await redis.get(key);
    if (cached === NEGATIVE_SENTINEL) return null;
    if (cached) {
      return JSON.parse(cached) as CachedUserSecurityFlags;
    }
  } catch {
    /* Redis unavailable — fall back to Postgres */
  }

  const [row] = await adminDb
    .select({
      isActive: authUsers.is_active,
      emailVerified: authUsers.emailVerified,
      mustChangePassword: authUsers.must_change_password,
      twoFactorEnabled: authUsers.twoFactorEnabled,
    })
    .from(authUsers)
    .where(eq(authUsers.id, userId))
    .limit(1);

  if (!row) {
    redis.set(key, NEGATIVE_SENTINEL, 'EX', MEMBERSHIP_NEGATIVE_TTL_SECONDS).catch(() => {});
    return null;
  }

  const flags: CachedUserSecurityFlags = {
    isActive: row.isActive !== false,
    emailVerified: Boolean(row.emailVerified),
    mustChangePassword: Boolean(row.mustChangePassword),
    twoFactorEnabled: Boolean(row.twoFactorEnabled),
  };
  redis.set(key, JSON.stringify(flags), 'EX', USER_FLAGS_TTL_SECONDS).catch(() => {});
  return flags;
}

/** O(1) batch invalidation of user security flags cache. */
export async function invalidateUserSecurityFlagsCache(userIds: string | string[]): Promise<void> {
  const ids = Array.isArray(userIds) ? userIds : [userIds];
  if (ids.length === 0) return;

  try {
    const keys = ids.map((id) => userFlagsKey(id));
    await redis.unlink(...keys);
  } catch {
    /* Redis best effort */
  }
}

/**
 * Resolves companies.id from a Better Auth organization ID.
 * Cached 1h in Redis — the org ↔ company relationship is immutable.
 */
export async function resolveCompanyIdFromOrg(organizationId: string): Promise<number | null> {
  const key = orgToCompanyKey(organizationId);
  try {
    const cached = await redis.get(key);
    if (cached === NEGATIVE_SENTINEL) return null;
    if (cached) return Number(cached);
  } catch {
    /* Cache miss — fall back to Postgres */
  }

  const [company] = await adminDb
    .select({ id: companies.id })
    .from(companies)
    .where(and(
      eq(companies.organization_id, organizationId),
      eq(companies.is_active, true),
    ))
    .limit(1);

  if (company) {
    Promise.allSettled([
      redis.set(key, String(company.id), 'EX', ORG_COMPANY_MAPPING_TTL_SECONDS),
      redis.set(companyToOrgKey(company.id), organizationId, 'EX', ORG_COMPANY_MAPPING_TTL_SECONDS),
    ]).catch(() => {});
    return company.id;
  }

  redis.set(key, NEGATIVE_SENTINEL, 'EX', MEMBERSHIP_NEGATIVE_TTL_SECONDS).catch(() => {});
  return null;
}

/**
 * Resolves Better Auth organization_id from companies.id.
 * Cached 1h in Redis — eliminates repeated `SELECT organization_id FROM companies` across RBAC & sessions.
 */
export async function resolveOrgIdFromCompany(companyId: number): Promise<string | null> {
  const key = companyToOrgKey(companyId);
  try {
    const cached = await redis.get(key);
    if (cached === NEGATIVE_SENTINEL) return null;
    if (cached) return cached;
  } catch {
    /* Cache miss — fall back to Postgres */
  }

  const [company] = await adminDb
    .select({ organizationId: companies.organization_id })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);

  if (company?.organizationId) {
    redis.set(key, company.organizationId, 'EX', ORG_COMPANY_MAPPING_TTL_SECONDS).catch(() => {});
    return company.organizationId;
  }

  redis.set(key, NEGATIVE_SENTINEL, 'EX', MEMBERSHIP_NEGATIVE_TTL_SECONDS).catch(() => {});
  return null;
}

/** Invalidates bidirectional org ↔ company cache entries (e.g. if company is deactivated). */
export async function invalidateCompanyOrgMapping(
  companyId: number,
  organizationId?: string | null,
): Promise<void> {
  try {
    const keys = [companyToOrgKey(companyId)];
    if (organizationId) keys.push(orgToCompanyKey(organizationId));
    await redis.unlink(...keys);
  } catch {
    /* Redis best effort */
  }
}
