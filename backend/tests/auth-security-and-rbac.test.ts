import { describe, expect, it, spyOn } from 'bun:test';
import { Elysia } from 'elysia';
import { apiApp, rootApp } from '../src/server';
import { auth, resolveRequestTenantSlug } from '../src/config/better-auth';
import { extractIpFromHeaders } from '../src/plugins/ip';
import { authGuard } from '../src/plugins/auth-guard';
import { tenantGuard } from '../src/plugins/tenant-guard';
import { mfaStepUp } from '../src/plugins/mfa-step-up';
import { errorHandlerPlugin } from '../src/plugins/error-handler';
import { redis } from '../src/core/cache/redis';
import { emailService } from '../src/core/email';
import {
  assertCallerContextCanManageRole,
  getEffectiveRolePriority,
} from '../src/modules/rbac/rbac.permission.service';
import {
  canCreatePosRegister,
  canCreateUser,
  canEmitSriDocument,
  canUploadFile,
} from '../src/modules/saas/entitlements.service';
import { cacheService } from '../src/core/cache';
import {
  clients,
  addToRoomIndex,
  broadcastLocal,
  closeAllSseClients,
  enforcePerUserSseCap,
  MAX_SSE_CONNECTIONS_PER_USER,
} from '../src/core/sse';
import { ALL_SAAS_PLAN_IDS, SAAS_PLAN_IDS } from '@app/schema/enums';
import { SAAS_PLANS } from '../src/seeds/saas-seed-data';

describe('Better Auth surface hardening (blocked sign-up & organization mutations)', () => {
  function mockBetterAuthRedis() {
    const store = new Map<string, string>();
    const getSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => store.get(key) ?? null) as typeof redis.get);
    const setSpy = spyOn(redis, 'set').mockImplementation((async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }) as typeof redis.set);
    const unlinkSpy = spyOn(redis, 'unlink').mockImplementation((async (...keys: string[]) => {
      for (const k of keys) store.delete(k);
      return keys.length;
    }) as typeof redis.unlink);
    const sendSpy = spyOn(redis, 'send').mockImplementation((async (cmd: string) => {
      if (cmd === 'EVAL') return 1;
      if (cmd === 'GETDEL') return null;
      return 'OK';
    }) as typeof redis.send);

    return () => {
      getSpy.mockRestore();
      setSpy.mockRestore();
      unlinkSpy.mockRestore();
      sendSpy.mockRestore();
    };
  }

  it('blocks direct POST /api/auth/sign-up/email with 403 SIGNUP_DISABLED', async () => {
    const restoreRedis = mockBetterAuthRedis();
    try {
      const res = await apiApp.handle(
        new Request('http://localhost/api/auth/sign-up/email', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            origin: 'http://localhost:5173',
          },
          body: JSON.stringify({
            email: 'attacker@example.com',
            password: 'Password123!',
            name: 'Attacker',
          }),
        }),
      );

      expect(res.status).toBe(403);
      const body = await res.json();
      expect(body.code).toBe('SIGNUP_DISABLED');
    } finally {
      restoreRedis();
    }
  });

  it('blocks unauthorized Better Auth organization plugin mutation endpoints with 403 ENDPOINT_DISABLED', async () => {
    const restoreRedis = mockBetterAuthRedis();
    const blockedEndpoints = [
      { method: 'POST', path: '/api/auth/organization/delete', body: { organizationId: 'org-1' } },
      { method: 'POST', path: '/api/auth/organization/update', body: { data: { name: 'Hacked' } } },
      { method: 'POST', path: '/api/auth/organization/invite-member', body: { email: 'x@y.com', role: 'admin' } },
      { method: 'POST', path: '/api/auth/organization/remove-member', body: { memberIdOrEmail: 'x@y.com' } },
      { method: 'POST', path: '/api/auth/organization/update-member-role', body: { memberId: 'm-1', role: 'owner' } },
      { method: 'POST', path: '/api/auth/organization/leave', body: { organizationId: 'org-1' } },
    ];

    try {
      for (const ep of blockedEndpoints) {
        const res = await apiApp.handle(
          new Request(`http://localhost${ep.path}`, {
            method: ep.method,
            headers: {
              'Content-Type': 'application/json',
              origin: 'http://localhost:5173',
            },
            body: JSON.stringify(ep.body),
          }),
        );
        expect(res.status).toBe(403);
        const data = await res.json();
        expect(data.code).toBe('ENDPOINT_DISABLED');
      }
    } finally {
      restoreRedis();
    }
  });
});

describe('IP extraction anti-spoofing & tenant slug isolation', () => {
  it('ignores spoofable x-client-ip and prioritizes cf-connecting-ip > x-real-ip', () => {
    const spoofed = extractIpFromHeaders(
      new Headers({
        'x-client-ip': '198.51.100.99',
        'x-real-ip': '203.0.113.10',
      }),
    );
    expect(spoofed.ipAddress).toBe('203.0.113.10');

    const cfFirst = extractIpFromHeaders(
      new Headers({
        'cf-connecting-ip': '::ffff:203.0.113.77',
        'x-real-ip': '10.0.0.1',
      }),
    );
    expect(cfFirst.ipAddress).toBe('203.0.113.77');
  });

  it('resolves tenant slug from Host or trusted Origin and rejects untrusted origins', () => {
    expect(
      resolveRequestTenantSlug(new Request('https://acme.zelys.app/api/products', { headers: { host: 'acme.zelys.app' } })),
    ).toBe('acme');

    expect(
      resolveRequestTenantSlug(
        new Request('https://api.zelys.app/api/products', {
          headers: { host: 'api.zelys.app', origin: 'https://beta.zelys.app' },
        }),
      ),
    ).toBe('beta');

    expect(
      resolveRequestTenantSlug(
        new Request('https://api.zelys.app/api/products', {
          headers: { host: 'api.zelys.app', origin: 'https://acme.evil.example' },
        }),
      ),
    ).toBeNull();

    expect(
      resolveRequestTenantSlug(new Request('https://in.zelys.app/api/profile/me', { headers: { host: 'in.zelys.app' } })),
    ).toBeNull();
  });

  it('never falls back to session.activeOrganizationId when an unknown tenant slug is requested', async () => {
    const getSessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue({
      user: {
        id: 'user-1',
        email: 'user@zelys.app',
        name: 'User',
        emailVerified: true,
        isActive: true,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
      session: {
        id: 'sess-1',
        userId: 'user-1',
        token: 'tok-1',
        activeOrganizationId: 'org-company-a',
      },
    } as any);

    const redisGetSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => {
      if (key === 'auth:user_flags:user-1') {
        return JSON.stringify({
          isActive: true,
          emailVerified: true,
          mustChangePassword: false,
          twoFactorEnabled: false,
        });
      }
      if (key === 'tenant:slug:ghost-tenant') {
        return '__NONE__';
      }
      if (key === 'org_to_company:org-company-a') {
        return '1';
      }
      if (key === 'auth:member:org-company-a:user-1') {
        return JSON.stringify({ status: 'ACTIVE', entityId: null });
      }
      return null;
    }) as typeof redis.get);

    try {
      const app = new Elysia({ prefix: '/api' })
        .use(errorHandlerPlugin)
        .use(tenantGuard)
        .get('/secret-data', ({ currentCompanyId }) => ({ companyId: currentCompanyId }));

      const res = await app.handle(
        new Request('https://api.zelys.app/api/secret-data', {
          headers: {
            host: 'api.zelys.app',
            origin: 'https://ghost-tenant.zelys.app',
          },
        }),
      );

      // Must reject with 403 instead of leaking org-company-a!
      expect(res.status).toBe(403);
    } finally {
      getSessionSpy.mockRestore();
      redisGetSpy.mockRestore();
    }
  });

  it('enforces mustChangePassword globally in authGuard across non-RBAC routes while allowing recovery endpoints', async () => {
    const getSessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue({
      user: {
        id: 'user-temp-pw',
        email: 'temp@zelys.app',
        name: 'Temp User',
        emailVerified: true,
        isActive: true,
        mustChangePassword: true,
        twoFactorEnabled: false,
      },
      session: {
        id: 'sess-temp',
        userId: 'user-temp-pw',
        token: 'tok-temp',
        activeOrganizationId: 'org-temp',
      },
    } as any);

    const redisGetSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => {
      if (key === 'auth:user_flags:user-temp-pw') {
        return JSON.stringify({
          isActive: true,
          emailVerified: true,
          mustChangePassword: true,
          twoFactorEnabled: false,
        });
      }
      if (key === 'org_to_company:org-temp') {
        return '99';
      }
      if (key === 'auth:member:org-temp:user-temp-pw') {
        return JSON.stringify({ status: 'ACTIVE', entityId: null });
      }
      if (key === 'rbac:auth_ctx:user-temp-pw:99') {
        return JSON.stringify({ roles: [], permissions: [], maxPriority: -1 });
      }
      return null;
    }) as typeof redis.get);

    try {
      const app = new Elysia({ prefix: '/api' })
        .use(errorHandlerPlugin)
        .use(authGuard)
        .get('/entities', () => ({ ok: true }))
        .get('/profile/me', () => ({ me: true }))
        .post('/profile/security/password', () => ({ changed: true }));

      // Blocked on non-RBAC ERP route
      const blocked = await app.handle(
        new Request('https://in.zelys.app/api/entities', { headers: { host: 'in.zelys.app' } }),
      );
      expect(blocked.status).toBe(403);
      expect((await blocked.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');

      // Allowed on recovery endpoints
      const meRes = await app.handle(
        new Request('https://in.zelys.app/api/profile/me', { headers: { host: 'in.zelys.app' } }),
      );
      expect(meRes.status).toBe(200);

      const pwRes = await app.handle(
        new Request('https://in.zelys.app/api/profile/security/password', {
          method: 'POST',
          headers: { host: 'in.zelys.app' },
        }),
      );
      expect(pwRes.status).toBe(200);
    } finally {
      getSessionSpy.mockRestore();
      redisGetSpy.mockRestore();
    }
  });
});

describe('MFA Step-Up zero-PG verification & SSE cookie-only auth', () => {
  it('enforces mfaStepUp on sensitive writes, exempts PUT /api/profile, and fails closed (503) on Redis error', async () => {
    let redisStepUpValue: string | null | Error = null;
    const redisGetSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => {
      if (key.startsWith('auth:mfa-step-up:')) {
        if (redisStepUpValue instanceof Error) throw redisStepUpValue;
        return redisStepUpValue;
      }
      return null;
    }) as typeof redis.get);

    try {
      const mockAuth = new Elysia({ name: 'mock-mfa-auth' }).derive({ as: 'scoped' }, ({ request }) => ({
        currentUserId: 'u-mfa',
        currentSessionId: 's-mfa',
        twoFactorEnabled: request.headers.get('x-mfa-enabled') === 'true',
      }));

      const app = new Elysia({ prefix: '/api' })
        .use(errorHandlerPlugin)
        .use(mockAuth)
        .use(mfaStepUp)
        .put('/profile', () => ({ updated: true }))
        .post('/rbac/roles', () => ({ created: true }));

      // 1. User without 2FA -> passes immediately
      const noMfa = await app.handle(
        new Request('http://localhost/api/rbac/roles', {
          method: 'POST',
          headers: { 'x-mfa-enabled': 'false' },
        }),
      );
      expect(noMfa.status).toBe(200);

      // 2. User with 2FA, no step-up -> blocked on RBAC mutation (403)
      redisStepUpValue = null;
      const blocked = await app.handle(
        new Request('http://localhost/api/rbac/roles', {
          method: 'POST',
          headers: { 'x-mfa-enabled': 'true' },
        }),
      );
      expect(blocked.status).toBe(403);

      // 3. User with 2FA, no step-up -> EXEMPT on PUT /api/profile
      const profileExempt = await app.handle(
        new Request('http://localhost/api/profile', {
          method: 'PUT',
          headers: { 'x-mfa-enabled': 'true' },
        }),
      );
      expect(profileExempt.status).toBe(200);

      // 4. User with 2FA + active step-up marker -> allowed
      redisStepUpValue = '1';
      const allowed = await app.handle(
        new Request('http://localhost/api/rbac/roles', {
          method: 'POST',
          headers: { 'x-mfa-enabled': 'true' },
        }),
      );
      expect(allowed.status).toBe(200);

      // 5. Redis error -> fail closed (503)
      redisStepUpValue = new Error('Redis down');
      const failClosed = await app.handle(
        new Request('http://localhost/api/rbac/roles', {
          method: 'POST',
          headers: { 'x-mfa-enabled': 'true' },
        }),
      );
      expect(failClosed.status).toBe(503);
    } finally {
      redisGetSpy.mockRestore();
    }
  });

  it('rejects SSE connections that pass ?token= in URL without a valid session cookie', async () => {
    const sendSpy = spyOn(redis, 'send').mockImplementation((async (cmd: string) => {
      if (cmd === 'EVAL') return [1, 29, 0];
      return 'OK';
    }) as typeof redis.send);
    try {
      const res = await apiApp.handle(
        new Request('http://localhost/api/sse?token=fake-secret-session-token&slug=acme'),
      );
      expect(res.status).toBe(401);
    } finally {
      sendSpy.mockRestore();
    }
  });
});

describe('RBAC hierarchy checks & change-email confirmation XSS escaping', () => {
  it('enforces strict role hierarchy and system role protection in assertCallerContextCanManageRole', () => {
    expect(getEffectiveRolePriority({ name: 'superadmin', priority: 0 })).toBe(100);
    expect(getEffectiveRolePriority({ name: 'admin', priority: 0 })).toBe(80);
    expect(getEffectiveRolePriority({ name: 'vendedor', priority: 20 })).toBe(20);

    // Superadmin can manage admin & custom roles
    expect(() =>
      assertCallerContextCanManageRole(
        { roles: ['superadmin'], maxPriority: 100 },
        { id: 2, name: 'admin', is_system: true, priority: 80 },
      ),
    ).not.toThrow();

    // Admin cannot manage system roles (contador/admin)
    expect(() =>
      assertCallerContextCanManageRole(
        { roles: ['admin'], maxPriority: 80 },
        { id: 3, name: 'contador', is_system: true, priority: 50 },
      ),
    ).toThrow();

    // Admin can manage custom role with lower priority
    expect(() =>
      assertCallerContextCanManageRole(
        { roles: ['admin'], maxPriority: 80 },
        { id: 4, name: 'vendedor', is_system: false, priority: 10 },
      ),
    ).not.toThrow();

    // Equal priority is blocked (prevents lateral privilege escalation)
    expect(() =>
      assertCallerContextCanManageRole(
        { roles: ['supervisor'], maxPriority: 30 },
        { id: 5, name: 'bodeguero', is_system: false, priority: 30 },
      ),
    ).toThrow();
  });

  it('escapes untrusted inputs in sendChangeEmailConfirmationEmail and produces plain-text fallback', async () => {
    const captured: Array<{ to: string; subject: string; html: string; text?: string }> = [];
    const sendSpy = spyOn(emailService, 'sendEmail').mockImplementation(
      async (to: string, subject: string, html: string, text?: string) => {
        captured.push({ to, subject, html, text });
        return { id: 'mock-change-email' };
      },
    );

    try {
      await emailService.sendChangeEmailConfirmationEmail('current@empresa.ec', {
        newEmail: `new<script>alert(1)</script>@empresa.ec`,
        confirmationUrl: `https://acme.zelys.app/verify-email?token=abc" onclick="evil()`,
        userName: `<img src=x onerror=alert(2)>`,
      });

      expect(captured).toHaveLength(1);
      expect(captured[0].html).not.toContain('<script>');
      expect(captured[0].html).not.toContain('<img src=x');
      expect(captured[0].html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
      expect(captured[0].html).toContain('&quot; onclick=&quot;evil()');
      expect(captured[0].text).toContain('https://acme.zelys.app/verify-email?token=abc');
    } finally {
      sendSpy.mockRestore();
    }
  });
});

describe('Elysia rootApp vs Better Auth GET routing & internal SPA guard', () => {
  it('routes Better Auth GET endpoints cleanly and isolates /_internal/spa from public API traffic', async () => {
    const store = new Map<string, string>();
    const getSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => store.get(key) ?? null) as typeof redis.get);
    const setSpy = spyOn(redis, 'set').mockImplementation((async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }) as typeof redis.set);
    const sendSpy = spyOn(redis, 'send').mockImplementation((async (cmd: string, args?: string[]) => {
      if (cmd === 'EVAL') {
        const script = args?.[0] ?? '';
        return script.includes('ZREMRANGEBYSCORE') ? [1, 14, 0] : 1;
      }
      if (cmd === 'GETDEL') return null;
      return 'OK';
    }) as typeof redis.send);

    try {
      // 1. /api/auth/ok must reach Better Auth directly
      const okRes = await rootApp.handle(new Request('http://localhost/api/auth/ok'));
      expect(okRes.status).toBe(200);
      expect(await okRes.json()).toEqual({ ok: true });

      // 2. /api/auth/verify-email?token=... must reach Better Auth (NOT 404 NOT_FOUND)
      const verifyRes = await rootApp.handle(
        new Request('http://localhost/api/auth/verify-email?token=invalid-test-token'),
      );
      expect(verifyRes.status).not.toBe(404);
      const verifyText = await verifyRes.text();
      expect(verifyText).not.toContain('Endpoint not registered under /api');

      // 3. /api/auth/organization/list without session returns 401 from Better Auth (NOT 404)
      const orgListRes = await rootApp.handle(new Request('http://localhost/api/auth/organization/list'));
      expect(orgListRes.status).toBe(401);

      // 4. Unknown /api/* path returns clean JSON 404 directly from Elysia errorHandlerPlugin
      const unknownApiRes = await rootApp.handle(new Request('http://localhost/api/does-not-exist-xyz'));
      expect(unknownApiRes.status).toBe(404);
      const unknownApiBody = await unknownApiRes.json();
      expect(unknownApiBody.code).toBe('NOT_FOUND');

      // 5. Unknown root path returns clean JSON 404 (wildcard .get('*', serveSpa) is gone)
      const unknownRootRes = await rootApp.handle(
        new Request('https://api.zelys.app/random-page', {
          headers: { host: 'api.zelys.app' },
        }),
      );
      expect(unknownRootRes.status).toBe(404);
      const unknownRootBody = await unknownRootRes.json();
      expect(unknownRootBody.code).toBe('NOT_FOUND');

      // 6. Direct call to /_internal/spa on api.zelys.app is rejected even with spoofed X-Original-Host
      const spoofedSpaRes = await rootApp.handle(
        new Request('https://api.zelys.app/_internal/spa', {
          headers: {
            host: 'api.zelys.app',
            'x-original-host': 'acme.zelys.app',
            'x-internal-spa': 'true',
          },
        }),
      );
      expect(spoofedSpaRes.status).toBe(404);
      const spoofedSpaBody = await spoofedSpaRes.json();
      expect(spoofedSpaBody.code).toBe('NOT_FOUND');

      // 7. GET /api/tenants/lookup-ruc/:ruc validates 13-digit RUC format cleanly
      const badRucRes = await rootApp.handle(new Request('http://localhost/api/tenants/lookup-ruc/12345'));
      expect(badRucRes.status).toBe(400);
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('blocks OAuth sign-up (requestSignUp / newUserCallbackURL) from tenant subdomains while allowing global portal', async () => {
    const store = new Map<string, string>();
    const getSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => store.get(key) ?? null) as typeof redis.get);
    const setSpy = spyOn(redis, 'set').mockImplementation((async (key: string, value: string) => {
      store.set(key, value);
      return 'OK';
    }) as typeof redis.set);
    const sendSpy = spyOn(redis, 'send').mockImplementation((async (cmd: string) => {
      if (cmd === 'EVAL') return 1;
      return 'OK';
    }) as typeof redis.send);

    try {
      const tenantSignUpRes = await rootApp.handle(
        new Request('https://api.zelys.app/api/auth/sign-in/social', {
          method: 'POST',
          headers: {
            host: 'api.zelys.app',
            origin: 'https://acme.zelys.app',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            provider: 'google',
            callbackURL: 'https://acme.zelys.app/login?session=true',
            newUserCallbackURL: 'https://acme.zelys.app/register?session=true',
            requestSignUp: true,
          }),
        }),
      );

      expect(tenantSignUpRes.status).toBe(403);
      const body = await tenantSignUpRes.json();
      expect(body.code).toBe('SIGNUP_DISABLED');
    } finally {
      getSpy.mockRestore();
      setSpy.mockRestore();
      sendSpy.mockRestore();
    }
  });

  it('keeps platform_unlimited hidden from public plans and treats -1 as unlimited across all entitlement checks', async () => {
    expect((SAAS_PLAN_IDS as readonly string[]).includes('platform_unlimited')).toBe(false);
    expect((ALL_SAAS_PLAN_IDS as readonly string[]).includes('platform_unlimited')).toBe(true);
    const hiddenPlan = SAAS_PLANS.find((p) => p.id === 'platform_unlimited');
    expect(hiddenPlan).toBeDefined();
    expect(hiddenPlan?.isActive).toBe(false);

    const cacheSpy = spyOn(cacheService, 'get').mockResolvedValue({
      companyId: 999,
      planId: 'platform_unlimited',
      planName: 'Plan Maestro Ilimitado (Interno)',
      planInterval: 'YEARLY',
      status: 'ACTIVE',
      currentPeriodStart: new Date().toISOString(),
      currentPeriodEnd: null,
      gracePeriodEndsAt: null,
      features: { 'modules.pos': true, 'modules.manufacturing': true },
      sriDocumentsLimit: -1,
      sriInterval: 'MONTHLY',
      maxUsers: -1,
      hasFreeAccountantSeat: true,
      maxPosRegisters: -1,
      maxStorageGb: -1,
    } as any);

    try {
      const [userRes, posRes, storageRes, sriRes] = await Promise.all([
        canCreateUser(999, 500),
        canCreatePosRegister(999, 100),
        canUploadFile(999, 100 * 1024 * 1024 * 1024, 50 * 1024 * 1024),
        canEmitSriDocument(999, 99_999),
      ]);

      expect(userRes.allowed).toBe(true);
      expect(userRes.limit).toBe(-1);
      expect(posRes.allowed).toBe(true);
      expect(posRes.limit).toBe(-1);
      expect(storageRes.allowed).toBe(true);
      expect(storageRes.limit).toBe(-1);
      expect(sriRes.allowed).toBe(true);
      expect(sriRes.limit).toBe(-1);
    } finally {
      cacheSpy.mockRestore();
    }
  });
});

describe('Phase 1 P0 hardening: Better Auth config, /api/entities RBAC, and SSE caps/backpressure', () => {
  it('configures Better Auth with zelys cookiePrefix, 900s freshAge, and disabled cookieCache', () => {
    expect(auth.options.advanced?.cookiePrefix).toBe('zelys');
    expect(auth.options.session?.freshAge).toBe(900);
    expect((auth.options.session as Record<string, unknown> | undefined)?.cookieCache).toBeUndefined();
  });

  it('blocks /api/entities/* with 403 when caller lacks required entity permissions', async () => {
    const getSessionSpy = spyOn(auth.api, 'getSession').mockResolvedValue({
      user: {
        id: 'user-no-perms',
        email: 'noperm@zelys.app',
        name: 'No Perms',
        emailVerified: true,
        isActive: true,
        mustChangePassword: false,
        twoFactorEnabled: false,
      },
      session: {
        id: 'sess-no-perms',
        userId: 'user-no-perms',
        token: 'tok-no-perms',
        activeOrganizationId: 'org-no-perms',
      },
    } as any);

    const redisGetSpy = spyOn(redis, 'get').mockImplementation((async (key: string) => {
      if (key === 'auth:user_flags:user-no-perms') {
        return JSON.stringify({
          isActive: true,
          emailVerified: true,
          mustChangePassword: false,
          twoFactorEnabled: false,
        });
      }
      if (key === 'org_to_company:org-no-perms') return '42';
      if (key === 'auth:member:org-no-perms:user-no-perms') {
        return JSON.stringify({ status: 'ACTIVE', entityId: null });
      }
      if (key === 'rbac:auth_ctx:user-no-perms:42') {
        return JSON.stringify({ roles: ['custom_empty'], permissions: [], maxPriority: 1 });
      }
      return null;
    }) as typeof redis.get);

    const redisSendSpy = spyOn(redis, 'send').mockImplementation((async (cmd: string) => {
      if (cmd === 'EVAL') return [1, 99, 0];
      return 'OK';
    }) as typeof redis.send);

    const cacheGetSpy = spyOn(cacheService, 'get').mockImplementation((async (key: string) => {
      if (key === 'rbac:auth_ctx:user-no-perms:42') {
        return { roles: ['custom_empty'], permissions: [], maxPriority: 1 };
      }
      if (key === 'tenant:entitlements:42') {
        return {
          companyId: 42,
          planId: 'pro_monthly',
          planName: 'Pro',
          planInterval: 'MONTHLY',
          status: 'ACTIVE',
          currentPeriodStart: new Date().toISOString(),
          currentPeriodEnd: null,
          gracePeriodEndsAt: null,
          features: { 'modules.clients': true, 'modules.suppliers': true, 'modules.employees': true },
          sriDocumentsLimit: -1,
          sriInterval: 'MONTHLY',
          maxUsers: 10,
          hasFreeAccountantSeat: true,
          maxPosRegisters: 2,
          maxStorageGb: 5,
        };
      }
      return null;
    }) as typeof cacheService.get);

    try {
      const endpoints = [
        { method: 'GET', path: '/api/entities' },
        { method: 'GET', path: '/api/entities/lookup/0990000001001' },
        { method: 'GET', path: '/api/entities/departments' },
        { method: 'POST', path: '/api/entities/departments', body: { name: 'IT' } },
        { method: 'GET', path: '/api/entities/job-titles' },
        { method: 'POST', path: '/api/entities/job-titles', body: { name: 'Dev' } },
      ];

      for (const ep of endpoints) {
        const res = await apiApp.handle(
          new Request(`https://api.zelys.app${ep.path}`, {
            method: ep.method,
            headers: {
              host: 'api.zelys.app',
              'content-type': 'application/json',
            },
            body: ep.body ? JSON.stringify(ep.body) : undefined,
          }),
        );
        expect(res.status).toBe(403);
      }
    } finally {
      getSessionSpy.mockRestore();
      redisGetSpy.mockRestore();
      redisSendSpy.mockRestore();
      cacheGetSpy.mockRestore();
    }
  });

  it('enforces per-user SSE connection cap, drops backpressured clients, and closes all clients cleanly', () => {
    closeAllSseClients();
    try {
      const closedIds: string[] = [];
      const userId = 'sse-cap-user';

      for (let i = 0; i < MAX_SSE_CONNECTIONS_PER_USER; i++) {
        const id = `${userId}:c-${i}`;
        const controller = {
          desiredSize: 1,
          enqueue: () => {},
          close: () => { closedIds.push(id); },
        } as unknown as ReadableStreamDefaultController<string>;
        const rooms = new Set([`user:${userId}`]);
        clients.set(id, { controller, rooms, userId, companyId: null, connectedAt: 1000 + i });
        addToRoomIndex(id, `user:${userId}`);
      }

      // Evict oldest when cap is reached
      const evicted = enforcePerUserSseCap(userId);
      expect(evicted).toBe(1);
      expect(closedIds).toEqual([`${userId}:c-0`]);
      expect(clients.has(`${userId}:c-0`)).toBe(false);
      expect(clients.size).toBe(MAX_SSE_CONNECTIONS_PER_USER - 1);

      // Backpressured client is disconnected on broadcastLocal
      const stalledId = `${userId}:stalled`;
      let stalledClosed = false;
      clients.set(stalledId, {
        controller: {
          desiredSize: 0,
          enqueue: () => { throw new Error('Should not enqueue to backpressured controller'); },
          close: () => { stalledClosed = true; },
        } as unknown as ReadableStreamDefaultController<string>,
        rooms: new Set([`user:${userId}`]),
        userId,
        companyId: null,
        connectedAt: 9999,
      });
      addToRoomIndex(stalledId, `user:${userId}`);

      broadcastLocal('test:event', { ok: true }, `user:${userId}`);
      expect(stalledClosed).toBe(true);
      expect(clients.has(stalledId)).toBe(false);

      // closeAllSseClients tears down remaining streams and room index
      closeAllSseClients();
      expect(clients.size).toBe(0);
    } finally {
      closeAllSseClients();
    }
  });
});
