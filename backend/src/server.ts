import { Elysia, t } from 'elysia';
import { cors } from '@elysiajs/cors';
import { openapi } from '@elysiajs/openapi';

// Routes
import { auth, isAllowedOriginUrl } from './config/better-auth';
import { tenantRoutes } from './modules/tenants';
import { profileRoutes } from './modules/profile';
import { productRoutes } from './modules/products';
import {
  clientRoutes,
  supplierRoutes,
  employeeRoutes,
  entityRoutes,
} from './modules/entities';
import { brandRoutes, uomRoutes, categoryRoutes, attributeRoutes } from './modules/catalog';
import { modulesRoutes, companyRoutes, vehiclesRoutes, warehousesRoutes } from './modules/settings';
import { sriRoutes, geonamesRoutes, taxonomyRoutes } from './modules/references';
import { rbacRoutes } from './modules/rbac';
import { locationsRoutes, toolLoansRoutes } from './modules/inventory';
import { webhooksRoutes } from './modules/webhooks';
import { saasRoutes } from './modules/saas';

// Plugins
import { rateLimit } from './plugins/rate-limit';
import { ssePlugin, initSSERedisAdapter, closeAllSseClients } from './core/sse';
import { errorHandlerPlugin } from './plugins/error-handler';

// Services, Config & Lifecycle
import { env } from './config/env';
import { serveSpa } from './core/spa';
import { startAuditWorker, stopAuditWorker } from './modules/audit';
import { disconnectRedis } from './core/cache/redis';
import { closeDatabaseConnections } from './core/db';

// ============================================================================
// 1. CORS — Delegates to shared isAllowedOriginUrl() from better-auth config
// ============================================================================

const corsOriginValidator = (request: Request): boolean => {
  const origin = request.headers.get('origin');
  if (!origin) return false;
  return isAllowedOriginUrl(origin);
};

const handleBetterAuth = ({ request }: { request: Request }) => auth.handler(request);

// ============================================================================
// 2. API APP (Sub-aplicación con todas las rutas del dominio, AOT habilitado)
// ============================================================================

export const apiApp = new Elysia({ prefix: '/api' })
  .use(cors({
    origin: corsOriginValidator,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Requested-With', 'x-client-id', 'x-turnstile-token', 'Authorization', 'Accept', 'Origin'],
    credentials: true,
    preflight: true,
    maxAge: 86400,
  }))
  .use(openapi({
    enabled: env.NODE_ENV !== 'production',
    path: '/openapi',
    documentation: {
      info: {
        title: 'Zelys ERP API',
        version: '2.0.0',
        description: 'API empresarial con autenticación multi-tenant y RBAC',
      },
      tags: [
        { name: 'Auth', description: 'Autenticación y autorización' },
        { name: 'Tenants', description: 'Registro, onboarding y handoff multi-tenant' },
        { name: 'Profile', description: 'Perfil personal, sesiones y seguridad MFA' },
        { name: 'RBAC', description: 'Roles, permisos y gestión de usuarios' },
        { name: 'SaaS', description: 'Planes, suscripciones y entitlements' },
        { name: 'Clients', description: 'Clientes' },
        { name: 'Suppliers', description: 'Proveedores' },
        { name: 'Employees', description: 'Empleados y transportistas' },
        { name: 'Entities', description: 'Entidades, departamentos y cargos' },
        { name: 'Products', description: 'Catálogo de productos' },
        { name: 'Categories', description: 'Categorías de productos' },
        { name: 'Catalogs', description: 'Catálogos del sistema (UOM, Marcas, Atributos)' },
        { name: 'Inventory', description: 'Ubicaciones, stock y custodia de herramientas' },
        { name: 'Settings', description: 'Configuración de empresa, menús, bodegas y vehículos' },
        { name: 'References', description: 'Catálogos de referencia (SRI, GeoNames, Taxonomía)' },
        { name: 'Webhooks', description: 'Recepción de webhooks externos' },
        { name: 'SSE', description: 'Eventos en tiempo real (Server-Sent Events)' },
      ],
    },
  }))
  .model({
    error: t.Object({
      message: t.String(),
      details: t.Optional(t.String()),
    }),
  })
  .use(errorHandlerPlugin)
  // Bun 1.4 native Bun.serve routes expose request.params with non-configurable properties;
  // clone into a plain object before Elysia schema coercion/defaults run Object.defineProperty.
  .onTransform({ as: 'global' }, (ctx) => {
    if (ctx.params) {
      ctx.params = { ...ctx.params };
    }
  })
  .get('/health', () => ({ status: 'ok', ts: Date.now() }))
  // Rate limiting applied via `as: 'scoped'` to all domain sub-routers
  // (/api/auth/* uses Better Auth's own secondaryStorage rate limiter)
  .use(rateLimit({
    max: env.NODE_ENV === 'production' ? 100 : 1000,
    windowMs: 60 * 1000,
    message: 'Demasiadas peticiones. Por favor, intenta más tarde.',
    skipIf: (request: Request) => {
      const pathname = new URL(request.url).pathname;
      return (
        pathname.startsWith('/api/openapi') ||
        pathname === '/api/health' ||
        pathname.startsWith('/api/sse') ||
        pathname.startsWith('/api/webhooks') ||
        pathname.startsWith('/api/auth')
      );
    },
  }))
  // Register explicit HTTP method wildcards so root `.get('*', serveSpa)` in Elysia 1.4
  // never takes radix-router precedence over Better Auth GET endpoints
  // (/verify-email, /callback/*, /organization/list, /get-session, /ok).
  .get('/auth/*', handleBetterAuth)
  .post('/auth/*', handleBetterAuth)
  .put('/auth/*', handleBetterAuth)
  .patch('/auth/*', handleBetterAuth)
  .delete('/auth/*', handleBetterAuth)
  .all('/auth/*', handleBetterAuth)
  .get('/auth', handleBetterAuth)
  .post('/auth', handleBetterAuth)
  .all('/auth', handleBetterAuth)
  // Domain routes
  .use(tenantRoutes)
  .use(profileRoutes)
  .use(webhooksRoutes)
  .use(ssePlugin)
  .use(clientRoutes)
  .use(supplierRoutes)
  .use(employeeRoutes)
  .use(productRoutes)
  .use(categoryRoutes)
  .use(attributeRoutes)
  .use(brandRoutes)
  .use(uomRoutes)
  .use(modulesRoutes)
  .use(rbacRoutes)
  .use(entityRoutes)
  .use(sriRoutes)
  .use(taxonomyRoutes)
  .use(geonamesRoutes)
  .use(locationsRoutes)
  .use(toolLoansRoutes)
  .use(companyRoutes)
  .use(vehiclesRoutes)
  .use(warehousesRoutes)
  .use(saasRoutes);

// ============================================================================
// 3. ROOT SERVER (Monta /api y ruta interna /_internal/spa para Caddy SSR)
// ============================================================================

export const rootApp = new Elysia()
  .use(errorHandlerPlugin)
  .get('/health', () => ({ status: 'ok', ts: Date.now() }))
  .use(apiApp)
  .get('/_internal/spa', serveSpa);

const app = rootApp;

if (import.meta.main) {
  app.listen({ port: env.PORT, hostname: '0.0.0.0' });

  // Background workers
  startAuditWorker();

  (async () => {
    try {
      await initSSERedisAdapter();
      console.log('✅ Redis Pub/Sub initialized');
    } catch {
      console.warn('⚠️ Redis Pub/Sub unavailable. SSE broadcasting limited to this node.');
    }
  })();

  const serverAddress = `http://${app.server?.hostname}:${app.server?.port}`;
  console.log(`
🚀 Zelys ERP Backend
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
📍 API: ${serverAddress}/api
📚 Docs: ${serverAddress}/api/openapi
🔌 SSE: ${serverAddress}/api/sse
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
`);

  let shuttingDown = false;
  async function shutdown(signal: string) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n⏳ Recibido ${signal}, cerrando servidor ordenadamente...`);
    stopAuditWorker();
    closeAllSseClients();
    await Promise.allSettled([
      app.stop(),
      disconnectRedis(),
      closeDatabaseConnections(),
    ]);
    process.exit(0);
  }

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

export type App = typeof apiApp;
