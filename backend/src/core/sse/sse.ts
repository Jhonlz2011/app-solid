import { Elysia, t } from 'elysia';
import { auth, resolveCompanyIdFromOrg, resolveRequestTenantSlug } from '../../config/better-auth';
import { getCachedMembership, getCachedUserSecurityFlags } from '../cache/auth-cache';
import { getTenantBySlug } from '../spa/spa-renderer.service';
import {
    clients,
    addToRoomIndex,
    cleanupClient,
    type SseClient,
} from './events';
import { getUserRoom, getCompanyRoom } from '@app/schema/realtime-events';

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
        };

        const flags = await getCachedUserSecurityFlags(userId);
        const isActive = flags ? flags.isActive : (rawUser.isActive !== false && rawUser.is_active !== false);
        const emailVerified = flags ? flags.emailVerified : Boolean(sessionData.user.emailVerified);

        if (!isActive || !emailVerified) {
            set.status = 401;
            return 'Sesión requerida';
        }

        const clientId = query.clientId || Bun.randomUUIDv7();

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
        const stream = new ReadableStream({
            start(controller) {
                const rooms = new Set<string>();
                if (userId) {
                    rooms.add(getUserRoom(userId));
                }
                if (companyId) {
                    rooms.add(getCompanyRoom(companyId));
                }

                const pingInterval = setInterval(() => {
                    try {
                        controller.enqueue(`event: heartbeat\ndata: ${Date.now()}\n\n`);
                    } catch {
                        cleanupClient(clientId, clientObj);
                        try {
                            controller.close();
                        } catch { /* ignore closed controller */ }
                    }
                }, 25000);

                clientObj = { controller, rooms, userId, companyId, pingInterval };

                // Cleanly tear down any prior connection sharing this clientId (including old rooms)
                const existingClient = clients.get(clientId);
                if (existingClient) {
                    cleanupClient(clientId, existingClient);
                    try {
                        existingClient.controller.close();
                    } catch { /* ignore closed controller */ }
                }

                clients.set(clientId, clientObj);

                for (const room of rooms) {
                    addToRoomIndex(clientId, room);
                }

                console.log(`🔌 SSE Connected: ${clientId} (userId: ${userId}, companyId: ${companyId ?? 'none'}, Total: ${clients.size})`);

                const connectPayload = JSON.stringify(clientId);
                controller.enqueue(`event: connected\ndata: ${connectPayload}\n\n`);
            },
            cancel() {
                if (cleanupClient(clientId, clientObj)) {
                    console.log(`🔌 SSE Disconnected: ${clientId} (Total: ${clients.size})`);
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
    });
