import { describe, expect, spyOn, test } from 'bun:test';
import { Elysia } from 'elysia';
import {
    BRANDING_CSS_VAR_KEYS,
    BRANDING_DEFAULTS,
    computeBrandingCssVars,
    isSafeAssetUrl,
    serializeBrandingCssVars,
} from '@app/schema/utils';
import {
    CheckUserEmailResponseSchema,
    RbacUserUpdateBodySchema,
    UserReferencesResponseSchema,
} from '@app/schema/backend';
import { rbac } from '../src/plugins/rbac';
import { errorHandlerPlugin } from '../src/plugins/error-handler';
import { auth } from '../src/config/better-auth';
import * as betterAuthConfig from '../src/config/better-auth';
import * as authCache from '../src/core/cache/auth-cache';
import * as redisModule from '../src/core/cache/redis';
import { cacheService } from '../src/core/cache';
import { getRoleById, getAllPermissions, getRolePermissions } from '../src/modules/rbac/rbac.roles.service';
import * as rbacPermService from '../src/modules/rbac/rbac.permission.service';
import * as entitlementsService from '../src/modules/saas/entitlements.service';
import { rootApp } from '../src/server';
import {
    clients,
    roomIndex,
    addToRoomIndex,
    cleanupClient,
    type SseClient,
} from '../src/core/sse/events';

describe('Shared Branding CSS & Asset URL Utilities (@app/schema/utils)', () => {
    test('isSafeAssetUrl accepts HTTPS and root-relative paths while rejecting XSS / breakouts', () => {
        expect(isSafeAssetUrl('https://cdn.zelys.app/logos/acme.webp')).toBe(true);
        expect(isSafeAssetUrl('/icons/logo-blank-192x192.png')).toBe(true);

        expect(isSafeAssetUrl(null)).toBe(false);
        expect(isSafeAssetUrl(undefined)).toBe(false);
        expect(isSafeAssetUrl('')).toBe(false);
        expect(isSafeAssetUrl('javascript:alert(1)')).toBe(false);
        expect(isSafeAssetUrl('data:image/svg+xml,<svg onload=alert(1)>')).toBe(false);
        expect(isSafeAssetUrl('//evil.com/logo.png')).toBe(false);
        expect(isSafeAssetUrl('https://cdn.zelys.app/a.png") ; background:red')).toBe(false);
        expect(isSafeAssetUrl('https://cdn.zelys.app/<script>.png')).toBe(false);
    });

    test('computeBrandingCssVars produces all 14 vars and safely falls back on invalid hex', () => {
        const valid = computeBrandingCssVars('#10b981', '#3b82f6');
        expect(Object.keys(valid)).toEqual([...BRANDING_CSS_VAR_KEYS]);
        expect(valid['--primary']).toBe('#10b981');
        expect(valid['--secondary']).toBe('#3b82f6');
        expect(valid['--bg-dark-val']).toBe('#020617');

        const fallback = computeBrandingCssVars('red; } body { display:none', 'not-a-color');
        expect(fallback['--primary']).toBe(BRANDING_DEFAULTS.primaryColor);
        expect(fallback['--secondary']).toBe(BRANDING_DEFAULTS.themeColor);

        const serialized = serializeBrandingCssVars('#2563eb', '#64748b');
        for (const key of BRANDING_CSS_VAR_KEYS) {
            expect(serialized).toContain(`${key}:`);
        }
    });

    test('RbacUserUpdateBodySchema only exposes tenant-mutable fields (no global username/email)', () => {
        const props = Object.keys(RbacUserUpdateBodySchema.properties);
        expect(props).toEqual(['roleIds', 'entityId', 'isActive']);
        expect(props).not.toContain('username');
        expect(props).not.toContain('email');

        expect(Object.keys(CheckUserEmailResponseSchema.properties)).toContain('membershipStatus');
        expect(Object.keys(UserReferencesResponseSchema.properties)).toContain('willPurgeStubAccount');
    });
});

describe('RBAC optimization, multi-permission macro & OAuth trustedProviders', () => {
    test('accountLinking.trustedProviders enables implicit linking for both Google and Microsoft', () => {
        const linking = (auth.options as any)?.account?.accountLinking;
        expect(linking?.enabled).toBe(true);
        expect(linking?.requireLocalEmailVerified).toBe(true);
        expect(linking?.trustedProviders).toEqual(['google', 'microsoft']);
    });

    test('rbac plugin accepts array of permissions (OR semantics) for read-only permissions catalog', async () => {
        const makeApp = (perms: string[]) =>
            new Elysia()
                .use(errorHandlerPlugin)
                .derive(() => ({
                    currentUserId: 'u-1',
                    currentCompanyId: null,
                    currentRoles: ['auditor'],
                    currentPermissions: perms,
                    mustChangePassword: false,
                }))
                .use(rbac)
                .get('/catalog', () => ({ ok: true }), {
                    permission: ['permissions.read', 'roles.read'],
                });

        const resRolesOnly = await makeApp(['roles.read']).handle(new Request('http://localhost/catalog'));
        expect(resRolesOnly.status).toBe(200);

        const resPermsOnly = await makeApp(['permissions.read']).handle(new Request('http://localhost/catalog'));
        expect(resPermsOnly.status).toBe(200);

        const resNeither = await makeApp(['users.read']).handle(new Request('http://localhost/catalog'));
        expect(resNeither.status).toBe(403);
    });

    test('getRoleById resolves cache-first from getAllRoles and throws 404 when missing', async () => {
        const fakeRoles = [
            { id: 28, name: 'superadmin', description: 'Owner', is_system: true, priority: 100, userCount: 1, permissionCount: 201 },
        ];
        const spy = spyOn(cacheService, 'getOrSet').mockResolvedValueOnce(fakeRoles as any);
        try {
            const role = await getRoleById(28, 1);
            expect(role.id).toBe(28);
            expect(role.permissionCount).toBe(201);
        } finally {
            spy.mockRestore();
        }

        const spyMissing = spyOn(cacheService, 'getOrSet').mockResolvedValueOnce(fakeRoles as any);
        try {
            await expect(getRoleById(999, 1)).rejects.toThrow('Rol no encontrado');
        } finally {
            spyMissing.mockRestore();
        }
    });

    test('getAllPermissions returns compact { all } payload without redundant grouped map', async () => {
        const entSpy = spyOn(entitlementsService, 'getTenantEntitlements').mockResolvedValueOnce({
            planId: 'pro_monthly',
            status: 'ACTIVE',
            features: ['modules.invoicing_sri'],
        } as any);
        const cacheSpy = spyOn(cacheService, 'getOrSet').mockResolvedValueOnce([
            { slug: 'users.read', module: 'users', action: 'read', description: 'Ver usuarios' },
            { slug: 'manufacturing.read', module: 'manufacturing', action: 'read', description: 'Ver manufactura' },
        ] as any);

        try {
            const res = await getAllPermissions(1);
            expect(Object.keys(res)).toEqual(['all']);
            expect(res.all).toHaveLength(1);
            expect(res.all[0].slug).toBe('users.read');
            expect((res as any).grouped).toBeUndefined();
        } finally {
            entSpy.mockRestore();
            cacheSpy.mockRestore();
        }
    });

    test('getRolePermissions caches compact { slug } array under rbac:role_perms:{companyId}:{roleId}', async () => {
        const fakePerms = [{ slug: 'users.read' }, { slug: 'roles.read' }];
        const cacheSpy = spyOn(cacheService, 'getOrSet').mockImplementationOnce(async (key: string) => {
            expect(key).toBe('rbac:role_perms:7:28');
            return fakePerms as any;
        });

        try {
            const res = await getRolePermissions(28, 7);
            expect(res).toEqual(fakePerms);
        } finally {
            cacheSpy.mockRestore();
        }
    });

    test('SSE cleanupClient prevents ghost cross-tenant rooms and reconnect cancel race conditions', () => {
        const clientId = 'test-sse-reconnect-client';
        const oldInterval = setInterval(() => {}, 60_000);
        const newInterval = setInterval(() => {}, 60_000);

        const oldClient: SseClient = {
            controller: { enqueue: () => {}, close: () => {} } as any,
            rooms: new Set(['user:u1', 'company:1']),
            userId: 'u1',
            companyId: 1,
            pingInterval: oldInterval,
        };
        const newClient: SseClient = {
            controller: { enqueue: () => {}, close: () => {} } as any,
            rooms: new Set(['user:u1', 'company:2']),
            userId: 'u1',
            companyId: 2,
            pingInterval: newInterval,
        };

        try {
            clients.set(clientId, oldClient);
            for (const r of oldClient.rooms) addToRoomIndex(clientId, r);

            // Reconnect on company:2 — tear down oldClient first
            expect(cleanupClient(clientId, oldClient)).toBe(true);
            expect(roomIndex.get('company:1')?.has(clientId) ?? false).toBe(false);

            clients.set(clientId, newClient);
            for (const r of newClient.rooms) addToRoomIndex(clientId, r);

            // Stale stream cancel() fires asynchronously with oldClient reference: MUST NOT remove newClient
            expect(cleanupClient(clientId, oldClient)).toBe(false);
            expect(clients.get(clientId)).toBe(newClient);
            expect(roomIndex.get('company:2')?.has(clientId)).toBe(true);

            // Real disconnect removes newClient and all its rooms cleanly
            expect(cleanupClient(clientId, newClient)).toBe(true);
            expect(clients.has(clientId)).toBe(false);
            expect(roomIndex.has('company:2')).toBe(false);
            expect(roomIndex.get('user:u1')?.has(clientId) ?? false).toBe(false);
        } finally {
            clearInterval(oldInterval);
            clearInterval(newInterval);
            cleanupClient(clientId);
        }
    });

    test('live Bun.serve HTTP server coerces numeric :id params on /api/rbac/roles/:id and /permissions without TypeError 500', async () => {
        const rateLimitSpy = spyOn(redisModule, 'evalScript').mockResolvedValue([1, 999, 0] as any);
        const sessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue({
            user: {
                id: 'u-live-1',
                email: 'admin@zelys.app',
                emailVerified: true,
                name: 'Admin',
            },
            session: {
                id: 'sess-live-1',
                activeOrganizationId: 'org-live-1',
            },
        } as any);
        const flagsSpy = spyOn(authCache, 'getCachedUserSecurityFlags').mockResolvedValue({
            isActive: true,
            emailVerified: true,
            mustChangePassword: false,
            twoFactorEnabled: false,
        });
        const orgSpy = spyOn(betterAuthConfig, 'resolveCompanyIdFromOrg').mockResolvedValue(1);
        const memberSpy = spyOn(authCache, 'getCachedMembership').mockResolvedValue({
            status: 'ACTIVE',
            entityId: null,
        });
        const rbacCtxSpy = spyOn(rbacPermService, 'getUserAuthContext').mockResolvedValue({
            roles: ['superadmin'],
            permissions: ['roles.read', 'permissions.read'],
            maxPriority: 100,
        });
        const entSpy = spyOn(entitlementsService, 'getTenantEntitlements').mockResolvedValue({
            planId: 'platform_unlimited',
            status: 'ACTIVE',
            features: ['modules.invoicing_sri'],
        } as any);
        const cacheSpy = spyOn(cacheService, 'getOrSet').mockImplementation(async (key: string) => {
            if (key === 'rbac:roles:list:1') {
                return [
                    { id: 11, name: 'gerente', description: 'Gerente', is_system: false, priority: 50, userCount: 1, permissionCount: 11 },
                ] as any;
            }
            if (key === 'rbac:role_perms:1:11') {
                return [{ slug: 'roles.read' }, { slug: 'users.read' }] as any;
            }
            if (key === 'rbac:permissions:global:v1') {
                return [
                    { slug: 'roles.read', module: 'roles', action: 'read', description: 'Ver roles' },
                    { slug: 'users.read', module: 'users', action: 'read', description: 'Ver usuarios' },
                ] as any;
            }
            return [] as any;
        });

        rootApp.listen({ port: 0, hostname: '127.0.0.1' });
        try {
            const port = rootApp.server?.port;
            expect(port).toBeDefined();
            const base = `http://127.0.0.1:${port}`;

            const [roleRes, rolePermsRes, allPermsRes] = await Promise.all([
                fetch(`${base}/api/rbac/roles/11`),
                fetch(`${base}/api/rbac/roles/11/permissions`),
                fetch(`${base}/api/rbac/permissions`),
            ]);

            expect(roleRes.status).toBe(200);
            expect(rolePermsRes.status).toBe(200);
            expect(allPermsRes.status).toBe(200);

            const roleBody = await roleRes.json() as { id: number; name: string };
            const rolePermsBody = await rolePermsRes.json() as Array<{ slug: string }>;
            const allPermsBody = await allPermsRes.json() as { all: Array<{ slug: string }> };

            expect(roleBody.id).toBe(11);
            expect(roleBody.name).toBe('gerente');
            expect(rolePermsBody).toEqual([{ slug: 'roles.read' }, { slug: 'users.read' }]);
            expect(allPermsBody.all).toHaveLength(2);
        } finally {
            await rootApp.stop(true);
            rateLimitSpy.mockRestore();
            sessionSpy.mockRestore();
            flagsSpy.mockRestore();
            orgSpy.mockRestore();
            memberSpy.mockRestore();
            rbacCtxSpy.mockRestore();
            entSpy.mockRestore();
            cacheSpy.mockRestore();
        }
    });
});
