import { describe, expect, it, spyOn } from 'bun:test';
import { Elysia, t } from 'elysia';
import { errorHandlerPlugin } from '../src/plugins/error-handler';
import { ipPlugin } from '../src/plugins/ip';
import { rbac } from '../src/plugins/rbac';
import { rateLimit } from '../src/plugins/rate-limit';
import { redis } from '../src/core/cache/redis';
import { DomainError } from '../src/core/errors';
import { apiApp } from '../src/server';

describe('Elysia 1.4 Encapsulation & AOT (errorHandlerPlugin, ipPlugin, rbac, OpenAPI)', () => {
  it('propagates errorHandlerPlugin globally (as: global) into nested sub-routers with AOT enabled', async () => {
    const childRouter = new Elysia({ prefix: '/child' })
      .get('/domain-error', () => {
        throw new DomainError('SKU duplicado', 422, {
          code: 'VALIDATION_ERROR',
          fieldErrors: [{ field: 'sku', message: 'Ya existe' }],
        });
      })
      .get('/pg-direct-23505', () => {
        const err = Object.assign(new Error('duplicate key'), {
          code: '23505',
          detail: 'Key (tax_id)=(1790012345001) already exists.',
        });
        throw err;
      })
      .get('/pg-drizzle-cause-23505', () => {
        const pgCause = Object.assign(new Error('duplicate key'), {
          code: '23505',
          detail: 'Key (email)=(user@zelys.app) already exists.',
        });
        throw new Error('Failed query: insert into auth_users', { cause: pgCause });
      })
      .get('/pg-drizzle-cause-23503', () => {
        const pgCause = Object.assign(new Error('fk violation'), { code: '23503' });
        throw new Error('Failed query: delete from products', { cause: pgCause });
      })
      .get('/pg-drizzle-cause-23502', () => {
        const pgCause = Object.assign(new Error('not null violation'), {
          code: '23502',
          column_name: 'business_name',
        });
        throw new Error('Failed query: insert into entities', { cause: pgCause });
      })
      .post(
        '/validate',
        ({ body }) => ({ ok: true, count: body.count }),
        { body: t.Object({ count: t.Number() }) },
      );

    const testApp = new Elysia()
      .use(errorHandlerPlugin)
      .use(childRouter);

    // 1. DomainError with fieldErrors (translateError maps VALIDATION_ERROR to localized message)
    const res1 = await testApp.handle(new Request('http://localhost/child/domain-error'));
    expect(res1.status).toBe(422);
    const body1 = await res1.json();
    expect(body1.code).toBe('VALIDATION_ERROR');
    expect(body1.message).toBe('Los datos proporcionados no son válidos');
    expect(body1.errors).toEqual([{ field: 'sku', message: 'Ya existe' }]);

    // 2. Direct Postgres 23505 error
    const res2 = await testApp.handle(new Request('http://localhost/child/pg-direct-23505'));
    expect(res2.status).toBe(409);
    const body2 = await res2.json();
    expect(body2.code).toBe('DUPLICATE_ENTRY');
    expect(body2.errors).toEqual([{ field: 'taxId', message: 'Este valor ya está registrado' }]);

    // 3. Drizzle 0.45+ cause-wrapped 23505 error
    const res3 = await testApp.handle(new Request('http://localhost/child/pg-drizzle-cause-23505'));
    expect(res3.status).toBe(409);
    const body3 = await res3.json();
    expect(body3.code).toBe('DUPLICATE_ENTRY');
    expect(body3.errors).toEqual([{ field: 'email', message: 'Este valor ya está registrado' }]);

    // 4. Drizzle cause-wrapped 23503 FK error
    const res4 = await testApp.handle(new Request('http://localhost/child/pg-drizzle-cause-23503'));
    expect(res4.status).toBe(409);
    const body4 = await res4.json();
    expect(body4.code).toBe('CONFLICT');

    // 5. Drizzle + postgres v4 cause-wrapped 23502 NOT NULL error (column_name)
    const res5 = await testApp.handle(new Request('http://localhost/child/pg-drizzle-cause-23502'));
    expect(res5.status).toBe(400);
    const body5 = await res5.json();
    expect(body5.code).toBe('VALIDATION_ERROR');
    expect(body5.errors).toEqual([{ field: 'business_name', message: 'Este campo es obligatorio' }]);

    // 6. TypeBox validation error inside sub-router
    const res6 = await testApp.handle(
      new Request('http://localhost/child/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ count: 'not-a-number' }),
      }),
    );
    expect(res6.status).toBe(400);
    const body6 = await res6.json();
    expect(body6.code).toBe('VALIDATION_ERROR');

    // 7. 404 Not Found
    const res7 = await testApp.handle(new Request('http://localhost/does-not-exist'));
    expect(res7.status).toBe(404);
    const body7 = await res7.json();
    expect(body7.code).toBe('NOT_FOUND');
  });

  it('propagates ipPlugin (as: scoped) derived ipAddress & userAgent to sub-routers', async () => {
    const child = new Elysia({ prefix: '/echo' })
      .use(ipPlugin)
      .get('/', ({ ipAddress, userAgent }) => ({ ipAddress, userAgent }));

    const res = await child.handle(
      new Request('http://localhost/echo', {
        headers: {
          'cf-connecting-ip': '::ffff:203.0.113.42',
          'user-agent': 'ZelysTestAgent/1.0',
        },
      }),
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ipAddress: '203.0.113.42',
      userAgent: 'ZelysTestAgent/1.0',
    });
  });

  it('enforces rbac macro (as: scoped) for unauthenticated, password change, forbidden, permitted, and superadmin', async () => {
    const mockAuth = new Elysia({ name: 'mock-auth' }).derive({ as: 'scoped' }, ({ request }) => {
      const mode = request.headers.get('x-test-auth') ?? 'anon';
      if (mode === 'anon') {
        return {
          currentUserId: undefined,
          currentCompanyId: null,
          currentRoles: [] as string[],
          currentPermissions: [] as string[],
          mustChangePassword: false,
        };
      }
      if (mode === 'must-change') {
        return {
          currentUserId: 'user-1',
          currentCompanyId: null,
          currentRoles: [] as string[],
          currentPermissions: ['products.read'],
          mustChangePassword: true,
        };
      }
      if (mode === 'forbidden') {
        return {
          currentUserId: 'user-2',
          currentCompanyId: null,
          currentRoles: ['admin'],
          currentPermissions: ['clients.read'],
          mustChangePassword: false,
        };
      }
      if (mode === 'allowed') {
        return {
          currentUserId: 'user-3',
          currentCompanyId: null,
          currentRoles: ['seller'],
          currentPermissions: ['products.read'],
          mustChangePassword: false,
        };
      }
      return {
        currentUserId: 'user-4',
        currentCompanyId: null,
        currentRoles: ['superadmin'],
        currentPermissions: [] as string[],
        mustChangePassword: false,
      };
    });

    const app = new Elysia()
      .use(errorHandlerPlugin)
      .use(mockAuth)
      .use(rbac)
      .get('/secret', () => ({ ok: true }), { permission: 'products.read' });

    const rAnon = await app.handle(new Request('http://localhost/secret'));
    expect(rAnon.status).toBe(401);

    const rMustChange = await app.handle(
      new Request('http://localhost/secret', { headers: { 'x-test-auth': 'must-change' } }),
    );
    expect(rMustChange.status).toBe(403);
    expect((await rMustChange.json()).code).toBe('PASSWORD_CHANGE_REQUIRED');

    const rForbidden = await app.handle(
      new Request('http://localhost/secret', { headers: { 'x-test-auth': 'forbidden' } }),
    );
    expect(rForbidden.status).toBe(403);
    expect((await rForbidden.json()).code).toBe('FORBIDDEN');

    const rAllowed = await app.handle(
      new Request('http://localhost/secret', { headers: { 'x-test-auth': 'allowed' } }),
    );
    expect(rAllowed.status).toBe(200);
    expect(await rAllowed.json()).toEqual({ ok: true });

    const rSuperadmin = await app.handle(
      new Request('http://localhost/secret', { headers: { 'x-test-auth': 'superadmin' } }),
    );
    expect(rSuperadmin.status).toBe(200);
    expect(await rSuperadmin.json()).toEqual({ ok: true });
  });

  it('mounts production apiApp with AOT enabled, /api/health, and /api/openapi/json spec', async () => {
    const healthRes = await apiApp.handle(new Request('http://localhost/api/health'));
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health.status).toBe('ok');
    expect(typeof health.ts).toBe('number');

    const specRes = await apiApp.handle(new Request('http://localhost/api/openapi/json'));
    expect(specRes.status).toBe(200);
    const spec = await specRes.json();
    expect(spec.info?.title).toBe('Zelys ERP API');
    expect(spec.paths).toBeDefined();
    expect(Object.keys(spec.paths).length).toBeGreaterThan(20);
    expect(spec.paths['/api/health']).toBeDefined();
    expect(spec.paths['/api/products/']).toBeDefined();
    expect(spec.paths['/api/clients/']).toBeDefined();

    // Legacy /api/swagger is removed
    const legacySwagger = await apiApp.handle(new Request('http://localhost/api/swagger'));
    expect(legacySwagger.status).toBe(404);
  });

  it('enforces rateLimit (as: scoped) across sub-routers with 200 headers, 429 block, and 503 fail-closed', async () => {
    let calls = 0;
    const sendSpy = spyOn(redis, 'send').mockImplementation((async (cmd: string) => {
      if (cmd !== 'EVAL') return 'OK';
      calls += 1;
      if (calls === 1) return [1, 1, 0];
      if (calls === 2) return [1, 0, 0];
      if (calls === 3) return [0, 0, 12];
      throw new Error('ECONNREFUSED');
    }) as typeof redis.send);

    try {
      const child = new Elysia({ prefix: '/sub' }).get('/ping', () => ({ ok: true }));
      const app = new Elysia()
        .use(rateLimit({ prefix: 'unit:rl', max: 2, windowMs: 60_000, keyGenerator: () => 'ip-1' }))
        .use(child);

      const r1 = await app.handle(new Request('http://localhost/sub/ping'));
      expect(r1.status).toBe(200);
      expect(r1.headers.get('X-RateLimit-Limit')).toBe('2');
      expect(r1.headers.get('X-RateLimit-Remaining')).toBe('1');

      const r2 = await app.handle(new Request('http://localhost/sub/ping'));
      expect(r2.status).toBe(200);
      expect(r2.headers.get('X-RateLimit-Remaining')).toBe('0');

      const r3 = await app.handle(new Request('http://localhost/sub/ping'));
      expect(r3.status).toBe(429);
      expect(r3.headers.get('Retry-After')).toBe('12');
      expect(r3.headers.get('X-RateLimit-Remaining')).toBe('0');
      expect((await r3.json()).code).toBe('TOO_MANY_REQUESTS');

      const r4 = await app.handle(new Request('http://localhost/sub/ping'));
      expect(r4.status).toBe(503);
      expect(r4.headers.get('Retry-After')).toBe('5');
      expect((await r4.json()).code).toBe('INTERNAL_ERROR');
    } finally {
      sendSpy.mockRestore();
    }
  });
});
