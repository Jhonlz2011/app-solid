import { Elysia, t } from 'elysia';
import { auth, resolveCompanyIdFromOrg, resolveRequestTenantSlug } from '../../config/better-auth';
import { getCachedMembership, getCachedUserSecurityFlags } from '../cache/auth-cache';
import { getTenantBySlug } from '../spa/spa-renderer.service';
import { createRateLimitGuard } from '../../plugins/rate-limit';
import {
    clients,
    addToRoomIndex,
    cleanupClient,
    ensureSharedHeartbeat,
    enforcePerUserSseCap,
    MAX_SSE_CONNECTIONS_GLOBAL,
    type SseClient,
} from './events';
import { getUserRoom, getCompanyRoom } from '@app/schema/realtime-events';

const sseConnectRateLimit = createRateLimitGuard({
    prefix: 'rate:sse:connect',
    max: 30,
    windowMs: 60 * 1000,
    message: 'Demasiadas conexiones en tiempo real. Espera un momento antes de reintentar.',
});

// --- SSE ROUTE PLUGIN ---
// Authenticates strictly via Better Auth httpOnly session cookies (never query tokens in URLs).
export const ssePlugin = new Elysia({ name: 'sse', prefix: '/sse', tags: ['SSE'] })
    .get('/', async ({ request, query, set }) => {
        const sessionData = await auth.api.getSession({
            headers: request.headers,
        }).catch(() => null);

        if (!sessionData?.user) {
            set.status = 401;
            return 'Sesión requerida';
        }

        const userId = sessionData.user.id;
        const rawUser = sessionData.user as typeof sessionData.user & {
            isActive?: boolean | null;
            is_active?: boolean | null;
            mustChangePassword?: boolean | null;
            must_change_password?: boolean | null;
        };

        const flags = await getCachedUserSecurityFlags(userId);
        const isActive = flags ? flags.isActive : (rawUser.isActive !== false && rawUser.is_active !== false);
        const emailVerified = flags ? flags.emailVerified : Boolean(sessionData.user.emailVerified);
        const mustChangePassword = flags
            ? flags.mustChangePassword
            : Boolean(rawUser.mustChangePassword || rawUser.must_change_password);

        if (!isActive || !emailVerified) {
            set.status = 401;
            return 'Sesión requerida';
        }
        if (mustChangePassword) {
            set.status = 403;
            return 'Debes actualizar tu contraseña temporal antes de continuar.';
        }

        const rawClientId = (query.clientId?.trim() || Bun.randomUUIDv7()).slice(0, 128);
        // Scope map key by userId so one user can never collide with or evict another user's stream.
        const clientKey = `${userId}:${rawClientId}`;

        if (!clients.has(clientKey) && clients.size >= MAX_SSE_CONNECTIONS_GLOBAL) {
            set.status = 503;
            return 'Límite global de conexiones en tiempo real alcanzado';
        }

        // Resolve company context strictly:
        // - If a tenant slug is present (Host or trusted Origin — or dev query fallback),
        //   it is the sole source of truth and NEVER falls back to session.activeOrganizationId.
        // - Only when no slug is present (global portal) do we use session.activeOrganizationId.
        let companyId: number | null = null;
        const slug = resolveRequestTenantSlug(request, query.slug);

        if (slug) {
            const hostCompany = await getTenantBySlug(slug);
            if (hostCompany?.isActive && hostCompany.organizationId) {
                const membership = await getCachedMembership(hostCompany.organizationId, userId);
                if (membership?.status === 'ACTIVE') {
                    companyId = hostCompany.id;
                }
            }
        } else {
            const activeOrgId = sessionData.session.activeOrganizationId;
            if (activeOrgId) {
                const [resolvedCompanyId, membership] = await Promise.all([
                    resolveCompanyIdFromOrg(activeOrgId),
                    getCachedMembership(activeOrgId, userId),
                ]);
                if (resolvedCompanyId && membership?.status === 'ACTIVE') {
                    companyId = resolvedCompanyId;
                }
            }
        }

        let clientObj: SseClient | undefined;
        let onAbort: (() => void) | null = null;
        const detachAbort = () => {
            if (onAbort) {
                request.signal.removeEventListener('abort', onAbort);
                onAbort = null;
            }
        };

        const stream = new ReadableStream<string>({
            start(controller) {
                const rooms = new Set<string>();
                if (userId) {
                    rooms.add(getUserRoom(userId));
                }
                if (companyId) {
                    rooms.add(getCompanyRoom(companyId));
                }

                clientObj = { controller, rooms, userId, companyId, connectedAt: Date.now() };

                // Cleanly tear down any prior connection sharing this scoped clientKey
                const existingClient = clients.get(clientKey);
                if (existingClient) {
                    cleanupClient(clientKey, existingClient);
                    try {
                        existingClient.controller.close();
                    } catch { /* ignore closed controller */ }
                }

                // Enforce per-user concurrent stream cap (evicts oldest stream if needed)
                enforcePerUserSseCap(userId);

                clients.set(clientKey, clientObj);
                ensureSharedHeartbeat();

                for (const room of rooms) {
                    addToRoomIndex(clientKey, room);
                }

                onAbort = () => {
                    detachAbort();
                    if (cleanupClient(clientKey, clientObj)) {
                        try {
                            controller.close();
                        } catch { /* ignore closed controller */ }
                    }
                };
                if (request.signal.aborted) {
                    onAbort();
                    return;
                }
                request.signal.addEventListener('abort', onAbort, { once: true });

                console.log(`🔌 SSE Connected: ${clientKey} (companyId: ${companyId ?? 'none'}, Total: ${clients.size})`);

                const connectPayload = JSON.stringify(rawClientId);
                try {
                    controller.enqueue(`event: connected\ndata: ${connectPayload}\n\n`);
                } catch {
                    onAbort?.();
                }
            },
            cancel() {
                detachAbort();
                if (cleanupClient(clientKey, clientObj)) {
                    console.log(`🔌 SSE Disconnected: ${clientKey} (Total: ${clients.size})`);
                }
            },
        });

        return new Response(stream, {
            headers: {
                'Content-Type': 'text/event-stream',
                'Cache-Control': 'no-cache',
                'Connection': 'keep-alive',
            },
        });
    }, {
        query: t.Object({
            clientId: t.Optional(t.String()),
            slug: t.Optional(t.String()),
        }),
        beforeHandle: sseConnectRateLimit,
    });
