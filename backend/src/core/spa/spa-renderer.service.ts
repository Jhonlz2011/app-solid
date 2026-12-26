import { timingSafeEqual } from 'node:crypto';
import { adminDb } from '../db';
import { companies } from '@app/schema/tables';
import { eq } from '@app/schema';
import type { TenantBrandingType } from '@app/schema/backend';
import { env } from '../../config/env';
import { redis } from '../cache/redis';
import {
    resolveSlugFromHost,
    isHexColor,
    BRANDING_DEFAULTS,
    isSafeAssetUrl,
    serializeBrandingCssVars,
} from '@app/schema/utils';
import { getTenantRouteMetadata } from '../../modules/settings/menu.service';

// Cache in-memory in production with a TTL (e.g., 5 minutes) + single-flight deduplication
let cachedHtml: string | null = null;
let lastHtmlFetchTime = 0;
let inflightHtmlPromise: Promise<string> | null = null;
const HTML_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutos
const HTML_FETCH_TIMEOUT_MS = 5000;

function resolveBlockedApiHostnames(): Set<string> {
    const blocked = new Set<string>(['api.zelys.app']);
    for (const candidate of [env.API_PUBLIC_URL, env.NODE_ENV === 'production' ? env.BETTER_AUTH_URL : undefined]) {
        if (!candidate) continue;
        try {
            blocked.add(new URL(candidate).hostname.toLowerCase());
        } catch {
            /* ignore malformed URL */
        }
    }
    return blocked;
}

// Database query caching for companies by slug (L1 short in-memory + L2 Redis for multi-replica coherence)
interface TenantBrandingRow {
    id: number;
    slug: string;
    organizationId?: string | null;
    businessName: string;
    tradeName: string | null;
    logoUrl: string | null;
    primaryColor: string;
    themeColor: string;
    loginBgUrl: string | null;
    isActive: boolean;
}

interface TenantCacheEntry {
    company: TenantBrandingRow | null;
    timestamp: number;
}
const tenantCache = new Map<string, TenantCacheEntry>();
const TENANT_L1_TTL_MS = 15 * 1000; // 15s L1 cache for burst absorption
const TENANT_L2_TTL_SECONDS = 120; // 2 min L2 Redis cache shared across replicas
const TENANT_MISS_TTL_SECONDS = 30;
const MAX_TENANT_CACHE_SIZE = 500;
const TENANT_MISS_SENTINEL = '__NONE__';

function tenantSlugCacheKey(slug: string): string {
    return `tenant:slug:${slug}`;
}

function setTenantL1(slug: string, company: TenantBrandingRow | null, now: number): void {
    if (tenantCache.size >= MAX_TENANT_CACHE_SIZE) {
        const oldestKey = tenantCache.keys().next().value;
        if (oldestKey) tenantCache.delete(oldestKey);
    }
    tenantCache.set(slug, { company, timestamp: now });
}

export function invalidateTenantCache(slug: string): void {
    tenantCache.delete(slug);
    redis.unlink(tenantSlugCacheKey(slug)).catch(() => {});
}

/** Shared tenant branding & org query with L1 (15s) + L2 Redis (120s) cache. */
export async function getTenantBySlug(slug: string) {
    const now = Date.now();
    const l1 = tenantCache.get(slug);
    if (l1 && (now - l1.timestamp < TENANT_L1_TTL_MS)) {
        return l1.company;
    }

    const redisKey = tenantSlugCacheKey(slug);
    try {
        const l2 = await redis.get(redisKey);
        if (l2 === TENANT_MISS_SENTINEL) {
            setTenantL1(slug, null, now);
            return null;
        }
        if (l2) {
            const parsed = JSON.parse(l2) as TenantBrandingRow;
            setTenantL1(slug, parsed, now);
            return parsed;
        }
    } catch {
        /* Redis unavailable — fall back to Postgres */
    }

    const [dbCompany] = await adminDb
        .select({
            id: companies.id,
            slug: companies.slug,
            organizationId: companies.organization_id,
            businessName: companies.business_name,
            tradeName: companies.trade_name,
            logoUrl: companies.logo_url,
            primaryColor: companies.primary_color,
            themeColor: companies.theme_color,
            loginBgUrl: companies.login_bg_url,
            isActive: companies.is_active,
        })
        .from(companies)
        .where(eq(companies.slug, slug))
        .limit(1);

    const company = dbCompany || null;
    setTenantL1(slug, company, now);
    redis
        .set(
            redisKey,
            company ? JSON.stringify(company) : TENANT_MISS_SENTINEL,
            'EX',
            company ? TENANT_L2_TTL_SECONDS : TENANT_MISS_TTL_SECONDS,
        )
        .catch(() => {});
    return company;
}

// Helper to escape HTML tags and characters
function escapeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

// Fetch index.html from frontend server (internal Docker network: http://frontend:80)
async function getRawHtml(): Promise<string> {
    const now = Date.now();
    if (cachedHtml && env.NODE_ENV === 'production' && (now - lastHtmlFetchTime < HTML_CACHE_TTL_MS)) {
        return cachedHtml;
    }

    if (inflightHtmlPromise) {
        return inflightHtmlPromise;
    }

    const baseUrl = env.FRONTEND_INTERNAL_URL;
    if (!baseUrl) {
        throw new Error('FRONTEND_INTERNAL_URL is not configured');
    }

    inflightHtmlPromise = (async () => {
        const response = await fetch(`${baseUrl}/index.html`, {
            headers: { 'X-Raw-Request': 'true' },
            signal: AbortSignal.timeout(HTML_FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new Error(`Failed to fetch raw index.html from ${baseUrl}/index.html: ${response.statusText}`);
        }
        const html = await response.text();
        if (env.NODE_ENV === 'production') {
            cachedHtml = html;
            lastHtmlFetchTime = Date.now();
        }
        return html;
    })().finally(() => {
        inflightHtmlPromise = null;
    });

    return inflightHtmlPromise;
}

// Helper: inject app-config JSON (deduplicated — uses callback to prevent $-pattern corruption)
function injectAppConfig(html: string, apiUrl: string, sseUrl: string): string {
    const json = JSON.stringify({
        apiUrl,
        sseUrl,
        ...(env.TURNSTILE_SITE_KEY ? { turnstileSiteKey: env.TURNSTILE_SITE_KEY } : {}),
    })
        .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    const replacement = `\n<script id="app-config" type="application/json">\n  ${json}\n</script>\n</head>`;
    return html.replace('</head>', () => replacement);
}

// Helper: inject negative SSR signal when a tenant subdomain does not exist or is inactive
function injectInvalidTenantSignal(html: string, slug: string): string {
    const safeJson = JSON.stringify({ invalid: true, slug })
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e');
    // Strip pre-JS branding fallback so stale localStorage branding of a deactivated tenant never flashes
    const stripped = html.replace(/<script\s+src=["']\/branding-fallback\.js["']\s*><\/script>\s*/gi, '');
    const tag = `\n<script id="tenant-data" type="application/json">\n  ${safeJson}\n</script>\n</head>`;
    return stripped.replace('</head>', () => tag);
}

/** Validates that an internal SPA SSR request originates from the trusted reverse proxy. */
export function isValidInternalSpaRequest(
    request: Request,
    configuredSecret: string,
    isProd: boolean,
): boolean {
    if (!isProd) return true;
    if (request.headers.get('x-internal-spa') !== 'true') return false;
    if (configuredSecret) {
        const provided = (request.headers.get('x-internal-spa-secret') || '').trim();
        const expectedBuf = Buffer.from(configuredSecret);
        const providedBuf = Buffer.from(provided);
        if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
            return false;
        }
    }
    return true;
}

// Dedicated internal Elysia route handler (GET /_internal/spa) called by Caddy for tenant SSR branding
export async function serveSpa({ request, query, set }: { request: Request; query: Record<string, string | undefined>; set: any }) {
    const url = new URL(request.url);

    // Defense-in-depth: never serve SPA for /api paths
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        set.status = 404;
        return { code: 'NOT_FOUND', message: 'Endpoint no encontrado' };
    }

    const rawHost = (request.headers.get('host') || '').trim().toLowerCase().split(':')[0];
    const originalHost = (env.TRUSTED_PROXY_HEADERS ? request.headers.get('x-original-host') : null)
        || request.headers.get('host')
        || '';
    const normalizedOriginalHost = originalHost.trim().toLowerCase().split(':')[0];

    // Never render SPA when accessed through the public API hostname (even with spoofed X-Original-Host)
    const blockedApiHostnames = resolveBlockedApiHostnames();
    if (blockedApiHostnames.has(rawHost) || blockedApiHostnames.has(normalizedOriginalHost)) {
        set.status = 404;
        return { code: 'NOT_FOUND', message: 'Recurso no encontrado en el servidor API' };
    }

    // In production, only accept requests rewritten internally by Caddy (private Docker network)
    if (!isValidInternalSpaRequest(request, env.INTERNAL_SPA_SECRET, env.NODE_ENV === 'production')) {
        set.status = 404;
        return { code: 'NOT_FOUND', message: 'Ruta no encontrada' };
    }

    const slug = resolveSlugFromHost(originalHost, env.NODE_ENV === 'production' ? null : query.slug);

    let html: string;
    try {
        html = await getRawHtml();
    } catch (fetchErr: any) {
        console.error('❌ Failed to fetch index.html template from frontend container:', fetchErr?.message || fetchErr);
        // Si el frontend no responde, devolvemos 502 para que Caddy active su handle_response y sirva el index.html local
        set.status = 502;
        return '502 Bad Gateway - Frontend template unavailable';
    }

    // Resolve API URL dynamically from env (no hardcoding)
    const apiUrl = env.API_PUBLIC_URL || (env.NODE_ENV === 'production' ? 'https://api.zelys.app' : env.BETTER_AUTH_URL);
    const sseUrl = `${apiUrl}/api/sse`;

    if (slug) {
        try {
            const company = await getTenantBySlug(slug);

            if (company && company.isActive) {
                // Strict hex color check
                const primCol = isHexColor(company.primaryColor) ? company.primaryColor : BRANDING_DEFAULTS.primaryColor;
                const secCol = isHexColor(company.themeColor) ? company.themeColor : BRANDING_DEFAULTS.themeColor;

                let headInjections = '\n<!-- Pre-inyectado por Elysia SPA Renderer -->';

                // 1. CSS Custom Properties for tenant styling (Single Source of Truth from @app/schema/utils)
                headInjections += `
<style id="tenant-branding">
  :root {
${serializeBrandingCssVars(primCol, secCol)}
  }
</style>
`;

                // 2. Pre-injected branding JSON data for SolidJS store hydration
                const tenantData: TenantBrandingType = {
                    id: company.id,
                    slug: company.slug,
                    businessName: company.businessName,
                    tradeName: company.tradeName || company.businessName,
                    logoUrl: isSafeAssetUrl(company.logoUrl) ? company.logoUrl : null,
                    primaryColor: primCol,
                    themeColor: secCol,
                    loginBgUrl: isSafeAssetUrl(company.loginBgUrl) ? company.loginBgUrl : null,
                    apiUrl,
                    sseUrl,
                    ...(env.TURNSTILE_SITE_KEY ? { turnstileSiteKey: env.TURNSTILE_SITE_KEY } : {}),
                };

                // Escape < and > to prevent XSS script closing injections
                const safeJsonString = JSON.stringify(tenantData)
                    .replace(/</g, '\\u003c')
                    .replace(/>/g, '\\u003e');

                headInjections += `
<script id="tenant-data" type="application/json">
  ${safeJsonString}
</script>
`;

                // 3. Dynamic manifest link (crossorigin API endpoint resolved dynamically)
                // PWA-01: manifest link is REPLACED (not appended) to avoid duplicates — see below

                // 4. Favicon and shortcut icons (URL validated + html escaped to prevent attribute breakouts)
                if (isSafeAssetUrl(company.logoUrl)) {
                    const escapedLogoUrl = escapeHtml(company.logoUrl);
                    headInjections += `
<link rel="shortcut icon" href="${escapedLogoUrl}">
<link rel="icon" type="image/webp" sizes="192x192" href="${escapedLogoUrl}">
<link rel="apple-touch-icon" href="${escapedLogoUrl}">
`;
                } else {
                    headInjections += `\n<link rel="shortcut icon" href="/favicon.ico">`;
                }

                // 7. Route Metadata (Aliases & Dynamic Labels) — Pre-boot script for 0ms mitigation
                try {
                    const { aliases, labels } = await getTenantRouteMetadata(company.id);
                    if (Object.keys(aliases).length > 0) {
                        const safeAliasJson = JSON.stringify(aliases)
                            .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

                        headInjections += `
<script id="route-aliases" type="application/json">${safeAliasJson}</script>
`;
                    }
                    if (Object.keys(labels).length > 0) {
                        const safeLabelsJson = JSON.stringify(labels)
                            .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

                        headInjections += `
<script id="route-labels" type="application/json">${safeLabelsJson}</script>
`;
                    }
                } catch (metaErr) {
                    // Non-critical: if metadata fails, the app works normally without masking
                    console.error('⚠️ Route metadata injection skipped:', metaErr);
                }

                // Remove existing static favicon tags to avoid duplicates
                html = html.replace(/<link[^>]+rel=["']?(?:shortcut icon|icon|apple-touch-icon)["']?[^>]*>/gi, '');

                // Strip client-side branding-fallback.js when SSR branding is injected
                // so cached localStorage branding never races ahead of fresh SSR #tenant-branding
                html = html.replace(/<script\s+src=["']\/branding-fallback\.js["']\s*><\/script>\s*/gi, '');

                // Inyectamos estilos, JSON y favicons en el head (callback avoids $-pattern interpretation)
                html = html.replace('</head>', () => `${headInjections}\n</head>`);

                // 5. Replace manifest link (NOT append) to avoid duplicate <link rel="manifest"> — PWA-01
                const manifestTag = `<link rel="manifest" crossorigin="use-credentials" href="${escapeHtml(apiUrl)}/api/tenants/tenant-manifest?slug=${encodeURIComponent(company.slug)}" />`;
                html = html.replace(/<link rel="manifest"[^>]*>/g, () => manifestTag);

                // 6. Title tag dynamic replacement (escaped + callback to prevent $-pattern & XSS injection)
                const titleText = escapeHtml(`${company.tradeName || company.businessName}`);
                html = html.replace(/<title>.*?<\/title>/, () => `<title>${titleText}</title>`);
            } else {
                // Tenant not found or inactive — inject negative signal so client purges any stale localStorage branding
                html = injectInvalidTenantSignal(html, slug);
                html = injectAppConfig(html, apiUrl, sseUrl);
            }
        } catch (dbError) {
            console.error('❌ Error resolving tenant from database in SPA renderer:', dbError);
            html = injectAppConfig(html, apiUrl, sseUrl);
        }
    } else {
        // No tenant resolved (landing page or default site)
        html = injectAppConfig(html, apiUrl, sseUrl);
    }

    set.headers['content-type'] = 'text/html; charset=utf-8';
    set.headers['cache-control'] = 'no-cache, no-store, must-revalidate';
    return html;
}
